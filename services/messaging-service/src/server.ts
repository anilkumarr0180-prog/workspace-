import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  verifyBearerUser,
  type BearerVerificationResult,
} from '../../../packages/supabase-kit/src/index.ts';
import {
  ServiceHttpClient,
  logStructured,
} from '../../../packages/service-client/src/index.ts';
import type { ServiceHealthResponse } from '../../../packages/shared-types/src/index.ts';
import { getAdminSupabaseClient } from '../../../lib/supabase/admin.ts';
import {
  listMyConversationsWithClient,
  getConversationMessagesWithClient,
  startOrGetConversationWithClient,
  sendMessageWithClient,
  markConversationReadWithClient,
  editMessageWithClient,
  deleteMessageWithClient,
} from '../../../lib/domain/messaging-management.ts';
import { parseCursor, UUID_REGEX } from '../../../lib/messages-cursor.ts';

const SERVICE_NAME = 'messaging-service';
const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024; // 10MB
const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
]);

export interface MessagingServerDeps {
  env?: Record<string, string | undefined>;
  verifyBearer?: (authHeader: string | undefined) => Promise<BearerVerificationResult>;
  getAdminClient?: () => SupabaseClient;
  notify?: (payload: {
    userId: string;
    type: string;
    title: string;
    message: string;
    link?: string;
    metadata?: Record<string, unknown>;
    idempotencyKey?: string;
  }) => Promise<void>;
  advanceProposalToInterviewing?: (proposalId: string, authHeader: string | undefined) => Promise<void>;
  queueEmail?: (payload: Record<string, unknown>) => Promise<void>;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readRawBuffer(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  try {
    const raw = (await readRawBuffer(req)).toString('utf8');
    if (!raw.trim()) return {};
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function verifyInternalToken(
  headerValue: string | string[] | undefined,
  expectedSecret: string | undefined
): boolean {
  if (!expectedSecret) return false;
  const provided = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedSecret, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function formatCallDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function buildSystemCallSummary(
  callType: 'audio' | 'video',
  status: string,
  durationSeconds: number | null
): string {
  const label = callType === 'video' ? 'Video call' : 'Audio call';
  if (status === 'ended' && durationSeconds !== null && durationSeconds >= 0) {
    return `${label} • ${formatCallDuration(durationSeconds)}`;
  }
  if (status === 'declined') return `${label} declined`;
  if (status === 'missed') return `Missed ${callType === 'video' ? 'video' : 'audio'} call`;
  return `${label} ended`;
}

export function createMessagingHandler(deps: MessagingServerDeps = {}) {
  const env = deps.env || process.env;
  const verifyUser = deps.verifyBearer || verifyBearerUser;
  const getAdmin = deps.getAdminClient || getAdminSupabaseClient;

  const sendNotification = async (payload: {
    userId: string;
    type: string;
    title: string;
    message: string;
    link?: string;
    metadata?: Record<string, unknown>;
    idempotencyKey?: string;
  }) => {
    if (deps.notify) {
      await deps.notify(payload).catch(() => undefined);
      return;
    }
    const notifUrl = env.NOTIFICATIONS_SERVICE_URL?.trim();
    const internalSecret = env.INTERNAL_SERVICE_SECRET?.trim();
    if (!notifUrl || !internalSecret) return;

    const client = new ServiceHttpClient({
      baseUrl: notifUrl,
      timeoutMs: 1500,
      serviceToken: internalSecret,
      serviceName: SERVICE_NAME,
    });
    await client.requestJsonSafe('/internal/notifications', {
      method: 'POST',
      body: payload,
    });
  };

  const advanceProposal = async (proposalId: string, authHeader: string | undefined) => {
    if (deps.advanceProposalToInterviewing) {
      await deps.advanceProposalToInterviewing(proposalId, authHeader).catch(() => undefined);
      return;
    }
    const proposalsUrl = env.PROPOSALS_SERVICE_URL?.trim();
    const bearerToken = authHeader?.replace(/^Bearer\s+/i, '').trim();
    if (proposalsUrl && bearerToken) {
      const client = new ServiceHttpClient({
        baseUrl: proposalsUrl,
        timeoutMs: 2000,
        serviceName: SERVICE_NAME,
      });
      const res = await client.requestJsonSafe(`/proposals/${proposalId}`, {
        method: 'PATCH',
        bearerToken,
        body: { action: 'update_status', status: 'interviewing' },
      });
      if (res.ok) return;
    }
    // Fallback direct update via admin if proposals-service is unreachable
    const admin = getAdmin();
    await admin
      .from('proposals')
      .update({ status: 'interviewing' })
      .eq('id', proposalId)
      .in('status', ['submitted', 'under_review'])
      .then(() => undefined, () => undefined);
  };

  const dispatchEmail = async (payload: Record<string, unknown>) => {
    if (deps.queueEmail) {
      await deps.queueEmail(payload).catch(() => undefined);
      return;
    }
    const emailUrl = env.EMAIL_WORKER_URL?.trim();
    const internalSecret = env.INTERNAL_SERVICE_SECRET?.trim();
    if (emailUrl && internalSecret) {
      const client = new ServiceHttpClient({
        baseUrl: emailUrl,
        timeoutMs: 2000,
        serviceToken: internalSecret,
        serviceName: SERVICE_NAME,
      });
      await client.requestJsonSafe('/internal/email/dispatch', {
        method: 'POST',
        body: payload,
      });
      return;
    }
    const { queueAndDispatchEmail } = await import('../../../lib/email/queue.ts');
    await queueAndDispatchEmail(payload as never).catch(() => undefined);
  };

  return async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'GET' && pathname === '/health') {
      const health: ServiceHealthResponse = {
        status: 'ok',
        service: SERVICE_NAME,
        timestamp: new Date().toISOString(),
        uptimeSeconds: Math.floor(process.uptime()),
      };
      sendJson(res, 200, health);
      return;
    }

    if (method === 'GET' && pathname === '/ready') {
      try {
        const admin = getAdmin();
        const { error } = await admin.from('conversations').select('id').limit(1);
        if (error) {
          sendJson(res, 503, { status: 'degraded', service: SERVICE_NAME, error: error.message });
          return;
        }
        sendJson(res, 200, { status: 'ok', service: SERVICE_NAME, ready: true });
      } catch (err: unknown) {
        sendJson(res, 503, {
          status: 'degraded',
          service: SERVICE_NAME,
          error: err instanceof Error ? err.message : 'Readiness check failed',
        });
      }
      return;
    }

    // Internal endpoint: POST /internal/system-message
    if (method === 'POST' && pathname === '/internal/system-message') {
      if (!verifyInternalToken(req.headers['x-internal-service-token'], env.INTERNAL_SERVICE_SECRET)) {
        sendJson(res, 401, { error: 'Unauthorized internal request', code: 'UNAUTHENTICATED' });
        return;
      }

      const body = await readJsonBody(req);
      if (!body) {
        sendJson(res, 400, { error: 'Invalid JSON payload' });
        return;
      }

      const contractId = typeof body.contractId === 'string' ? body.contractId.trim() : '';
      const content = typeof body.content === 'string' ? body.content.trim() : '';
      const requestedSenderId = typeof body.senderId === 'string' ? body.senderId.trim() : undefined;

      if (!UUID_REGEX.test(contractId) || !content) {
        sendJson(res, 400, { error: 'Valid contractId and content are required' });
        return;
      }

      try {
        const admin = getAdmin();
        const { data: convId, error: rpcError } = await admin.rpc(
          'create_or_get_contract_conversation',
          { p_contract_id: contractId }
        );

        let targetConvId = (convId as string | null) || null;
        if (rpcError || !targetConvId) {
          const { data: existingConv } = await admin
            .from('conversations')
            .select('id')
            .eq('contract_id', contractId)
            .maybeSingle();
          targetConvId = existingConv?.id || null;
        }

        if (!targetConvId) {
          sendJson(res, 404, { error: 'Contract conversation could not be resolved' });
          return;
        }

        let actualSender = requestedSenderId && UUID_REGEX.test(requestedSenderId) ? requestedSenderId : undefined;
        if (!actualSender) {
          const { data: contract } = await admin
            .from('contracts')
            .select('client_id, freelancer_id')
            .eq('id', contractId)
            .maybeSingle();
          actualSender = contract?.client_id || contract?.freelancer_id;
        }

        if (!actualSender) {
          sendJson(res, 404, { error: 'Contract participants not found' });
          return;
        }

        const { data: inserted, error: insertError } = await admin
          .from('messages')
          .insert({
            conversation_id: targetConvId,
            sender_id: actualSender,
            content,
            message_type: 'system',
          })
          .select('id')
          .single();

        if (insertError) {
          sendJson(res, 500, { error: insertError.message });
          return;
        }

        sendJson(res, 200, { success: true, conversationId: targetConvId, messageId: inserted?.id });
      } catch (err: unknown) {
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : 'Failed to create system message',
        });
      }
      return;
    }

    // All remaining endpoints require authenticated Bearer JWT
    const authHeader = req.headers.authorization;
    const auth = await verifyUser(authHeader);
    if (!auth.ok) {
      sendJson(res, 401, { error: auth.error || 'Authentication required', code: 'UNAUTHENTICATED' });
      return;
    }

    const { userId, email, supabase } = auth.context;

    // 1. GET /messages
    if (method === 'GET' && pathname === '/messages') {
      const unreadOnly = url.searchParams.get('unreadCount') === 'true';
      if (unreadOnly) {
        try {
          const { data: participations, error: partError } = await supabase
            .from('conversation_participants')
            .select('conversation_id, last_read_at')
            .eq('user_id', userId);

          if (partError || !participations || participations.length === 0) {
            sendJson(res, 200, { success: true, count: 0 });
            return;
          }

          const convIds = participations.map((p: { conversation_id: string }) => p.conversation_id);
          let minLastRead = Infinity;
          const readMap = new Map<string, number>();
          for (const p of participations) {
            const t = new Date(p.last_read_at).getTime();
            readMap.set(p.conversation_id, t);
            if (t < minLastRead) minLastRead = t;
          }

          const { data: recentMsgs, error: msgError } = await supabase
            .from('messages')
            .select('conversation_id, created_at')
            .in('conversation_id', convIds)
            .neq('sender_id', userId)
            .gt('created_at', new Date(minLastRead).toISOString())
            .is('deleted_at', null);

          if (msgError || !recentMsgs) {
            sendJson(res, 200, { success: true, count: 0 });
            return;
          }

          let totalUnread = 0;
          for (const msg of recentMsgs) {
            const lastRead = readMap.get(msg.conversation_id) || 0;
            if (new Date(msg.created_at).getTime() > lastRead) totalUnread++;
          }
          sendJson(res, 200, { success: true, count: totalUnread });
        } catch {
          sendJson(res, 200, { success: true, count: 0 });
        }
        return;
      }

      const search = url.searchParams.get('q') || undefined;
      const cursor = url.searchParams.get('cursor') || undefined;
      const limitParam = url.searchParams.get('limit');
      let limit: number | undefined;
      if (limitParam) {
        const parsed = parseInt(limitParam, 10);
        if (!isNaN(parsed) && parsed > 0) limit = Math.min(parsed, 100);
      }

      const parsedCursor = cursor ? parseCursor(cursor) : null;
      const result = await listMyConversationsWithClient(supabase, userId, {
        search,
        limit,
        cursorLastMessageAt: parsedCursor?.createdAt,
        cursorId: parsedCursor?.id,
      });
      if (!result.success) {
        sendJson(res, 400, { error: result.error || 'Failed to fetch conversations' });
        return;
      }
      sendJson(res, 200, result);
      return;
    }

    // 2. POST /messages
    if (method === 'POST' && pathname === '/messages') {
      const body = await readJsonBody(req);
      if (!body) {
        sendJson(res, 400, { error: 'Invalid JSON payload' });
        return;
      }

      if (body.proposalId || body.contractId || body.recipientId) {
        const result = await startOrGetConversationWithClient(supabase, userId, {
          proposalId: typeof body.proposalId === 'string' ? body.proposalId : undefined,
          contractId: typeof body.contractId === 'string' ? body.contractId : undefined,
          recipientId: typeof body.recipientId === 'string' ? body.recipientId : undefined,
          title: typeof body.title === 'string' ? body.title : undefined,
        });

        if (!result.success) {
          const status = result.error?.includes('Unauthorized') ? 403 : 400;
          sendJson(res, status, { error: result.error || 'Failed to initialize conversation' });
          return;
        }

        if (result.conversationId && typeof body.initialMessage === 'string' && body.initialMessage.trim()) {
          await sendMessageWithClient(supabase, userId, {
            conversationId: result.conversationId,
            content: body.initialMessage.trim(),
            messageType: 'text',
          });
        }

        sendJson(res, 201, result);
        return;
      }

      if (
        typeof body.conversationId === 'string' &&
        (body.content !== undefined || body.attachmentPath)
      ) {
        const result = await sendMessageWithClient(supabase, userId, {
          conversationId: body.conversationId,
          content: typeof body.content === 'string' ? body.content : '',
          messageType: 'text',
        });

        if (!result.success) {
          const status = result.error?.includes('Unauthorized') ? 403 : 400;
          sendJson(res, status, { error: result.error || 'Failed to send message' });
          return;
        }

        sendJson(res, 201, result);
        return;
      }

      sendJson(res, 400, {
        error: 'Invalid request body. Expected proposalId, contractId, or message payload',
      });
      return;
    }

    // 3. POST /messages/:conversationId/read
    const readMatch = pathname.match(/^\/messages\/([^/]+)\/read$/);
    if (method === 'POST' && readMatch) {
      const conversationId = readMatch[1];
      const result = await markConversationReadWithClient(supabase, userId, conversationId);
      if (!result.success) {
        const status = result.error?.includes('Unauthorized') ? 403 : 400;
        sendJson(res, status, { error: result.error || 'Failed to update read status' });
        return;
      }
      sendJson(res, 200, { success: true });
      return;
    }

    // 4. POST /messages/:conversationId/attachments
    const attachUploadMatch = pathname.match(/^\/messages\/([^/]+)\/attachments$/);
    if (method === 'POST' && attachUploadMatch) {
      const conversationId = attachUploadMatch[1];
      if (!UUID_REGEX.test(conversationId)) {
        sendJson(res, 400, { error: 'Invalid conversation identifier' });
        return;
      }

      try {
        const rawBuf = await readRawBuffer(req);
        const contentType = req.headers['content-type'] || '';
        const webReq = new Request('http://127.0.0.1/upload', {
          method: 'POST',
          headers: contentType ? { 'content-type': contentType } : {},
          body: new Uint8Array(rawBuf),
        });
        const formData = await webReq.formData();
        const file = formData.get('file') as File | null;
        if (!file) {
          sendJson(res, 400, { error: 'No file was provided in the upload request' });
          return;
        }
        if (file.size > MAX_ATTACHMENT_SIZE) {
          sendJson(res, 400, {
            error: `File size exceeds the 10MB limit (uploaded: ${(file.size / (1024 * 1024)).toFixed(1)}MB)`,
          });
          return;
        }
        if (!ALLOWED_MIME_TYPES.has(file.type)) {
          sendJson(res, 400, {
            error: `File type "${file.type || 'unknown'}" is not supported. Allowed formats: JPG, PNG, WebP, GIF, PDF, DOC, DOCX, TXT`,
          });
          return;
        }

        const { data: myParticipant, error: partError } = await supabase
          .from('conversation_participants')
          .select('id')
          .eq('conversation_id', conversationId)
          .eq('user_id', userId)
          .maybeSingle();

        if (partError || !myParticipant) {
          sendJson(res, 403, { error: 'Unauthorized to upload attachments to this conversation' });
          return;
        }

        const sanitizedName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
        const storagePath = `${conversationId}/${Date.now()}_${sanitizedName}`;
        const admin = getAdmin();
        const buffer = Buffer.from(await file.arrayBuffer());

        const { error: uploadError } = await admin.storage
          .from('workspace-message-attachments')
          .upload(storagePath, buffer, { contentType: file.type, upsert: false });

        if (uploadError) {
          sendJson(res, 400, { error: uploadError.message });
          return;
        }

        const { data: signed } = await admin.storage
          .from('workspace-message-attachments')
          .createSignedUrl(storagePath, 3600);

        sendJson(res, 201, {
          success: true,
          path: storagePath,
          name: file.name,
          size: file.size,
          type: file.type,
          signedUrl: signed?.signedUrl,
        });
      } catch (err: unknown) {
        sendJson(res, 400, {
          error: err instanceof Error ? err.message : 'Error uploading attachment',
        });
      }
      return;
    }

    // 5. GET /messages/:conversationId/attachments/url?path=...
    const attachUrlMatch = pathname.match(/^\/messages\/([^/]+)\/attachments\/url$/);
    if (method === 'GET' && attachUrlMatch) {
      const conversationId = attachUrlMatch[1];
      const attachmentPath = url.searchParams.get('path') || '';
      if (!UUID_REGEX.test(conversationId) || !attachmentPath || !attachmentPath.startsWith(`${conversationId}/`)) {
        sendJson(res, 400, { error: 'Invalid attachment path' });
        return;
      }

      const { data: participant } = await supabase
        .from('conversation_participants')
        .select('id')
        .eq('conversation_id', conversationId)
        .eq('user_id', userId)
        .maybeSingle();

      if (!participant) {
        sendJson(res, 403, { error: 'Unauthorized to access this attachment' });
        return;
      }

      const { data: messageRecord, error: msgErr } = await supabase
        .from('messages')
        .select('id, deleted_at')
        .eq('conversation_id', conversationId)
        .eq('attachment_path', attachmentPath)
        .is('deleted_at', null)
        .maybeSingle();

      if (msgErr || !messageRecord) {
        sendJson(res, 404, { error: 'Attachment not found or message was deleted' });
        return;
      }

      const admin = getAdmin();
      const { data: signed, error: signError } = await admin.storage
        .from('workspace-message-attachments')
        .createSignedUrl(attachmentPath, 3600);

      if (signError || !signed?.signedUrl) {
        sendJson(res, 500, { error: signError?.message || 'Failed to generate signed download URL' });
        return;
      }

      sendJson(res, 200, { success: true, url: signed.signedUrl });
      return;
    }

    // 6. PATCH/DELETE /messages/:conversationId/:messageId
    const messageItemMatch = pathname.match(/^\/messages\/([^/]+)\/([^/]+)$/);
    if (messageItemMatch && (method === 'PATCH' || method === 'DELETE')) {
      const messageId = messageItemMatch[2];
      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        if (!body || typeof body.content !== 'string' || !body.content.trim()) {
          sendJson(res, 400, { error: 'Content is required' });
          return;
        }
        const result = await editMessageWithClient(supabase, userId, {
          messageId,
          content: body.content,
        });
        if (!result.success) {
          const status = result.error?.includes('Unauthorized') ? 403 : 400;
          sendJson(res, status, { error: result.error || 'Failed to edit message' });
          return;
        }
        sendJson(res, 200, {
          success: true,
          content: result.message?.content,
          editedAt: result.message?.editedAt,
          updatedAt: result.message?.updatedAt,
        });
        return;
      }

      const result = await deleteMessageWithClient(supabase, userId, messageId);
      if (!result.success) {
        const status = result.error?.includes('Unauthorized') ? 403 : 400;
        sendJson(res, status, { error: result.error || 'Failed to delete message' });
        return;
      }
      sendJson(res, 200, {
        success: true,
        deletedAt: result.deletedAt,
        updatedAt: result.updatedAt,
      });
      return;
    }

    // 7. GET/POST /messages/:conversationId
    const convMatch = pathname.match(/^\/messages\/([^/]+)$/);
    if (convMatch && (method === 'GET' || method === 'POST')) {
      const conversationId = convMatch[1];
      if (!UUID_REGEX.test(conversationId)) {
        sendJson(res, 400, { error: 'Invalid conversation identifier' });
        return;
      }

      if (method === 'GET') {
        const before = url.searchParams.get('before') || undefined;
        const after = url.searchParams.get('after') || undefined;
        const limitParam = url.searchParams.get('limit');
        let limit = 40;
        if (limitParam !== null) {
          const parsedLimit = parseInt(limitParam, 10);
          if (isNaN(parsedLimit) || parsedLimit <= 0) {
            sendJson(res, 400, { error: 'Invalid limit parameter' });
            return;
          }
          limit = Math.min(parsedLimit, 100);
        }
        if (before && !parseCursor(before)) {
          sendJson(res, 400, { error: 'Invalid cursor parameter' });
          return;
        }
        if (after && !parseCursor(after)) {
          sendJson(res, 400, { error: 'Invalid cursor parameter' });
          return;
        }

        const [convQuery, messagesRes] = await Promise.all([
          supabase
            .from('conversations')
            .select(`
              id,
              created_by,
              job_id,
              proposal_id,
              contract_id,
              title,
              last_message_at,
              created_at,
              updated_at,
              jobs:job_id ( id, title ),
              contracts:contract_id ( id, title, status, contract_type, hourly_rate, fixed_price, weekly_hour_limit ),
              conversation_participants (
                id,
                conversation_id,
                user_id,
                last_read_at,
                joined_at,
                profiles:user_id (
                  id,
                  full_name,
                  avatar_url,
                  username,
                  title,
                  active_mode
                )
              )
            `)
            .eq('id', conversationId)
            .single(),
          getConversationMessagesWithClient(supabase, userId, {
            conversationId,
            beforeCreatedAt: before ? (parseCursor(before)?.createdAt ?? before) : undefined,
            limit,
          }),
        ]);

        if (convQuery.error || !convQuery.data) {
          sendJson(res, 404, { error: 'Conversation not found' });
          return;
        }

        const rawConv = convQuery.data as unknown as {
          id: string;
          created_by: string;
          job_id: string | null;
          proposal_id: string | null;
          contract_id: string | null;
          title: string | null;
          last_message_at: string;
          created_at: string;
          updated_at: string;
          jobs?: { id: string; title: string } | null;
          contracts?: Record<string, unknown> | null;
          conversation_participants?: Array<{
            id: string;
            conversation_id: string;
            user_id: string;
            last_read_at: string;
            joined_at: string;
            profiles?: {
              id: string;
              full_name: string | null;
              avatar_url: string | null;
              username: string | null;
              title: string | null;
              active_mode?: string;
            } | null;
          }>;
        };

        const isParticipant = rawConv.conversation_participants?.some((p) => p.user_id === userId);
        if (!isParticipant) {
          sendJson(res, 403, { error: 'Access denied' });
          return;
        }

        if (!messagesRes.success) {
          const err = messagesRes.error || '';
          if (err.includes('Unauthorized') || err.includes('Access denied')) {
            sendJson(res, 403, { error: 'Access denied' });
            return;
          }
          if (err.includes('Invalid cursor')) {
            sendJson(res, 400, { error: 'Invalid cursor parameter' });
            return;
          }
          sendJson(res, 500, { error: 'Failed to retrieve messages' });
          return;
        }

        const participants = (rawConv.conversation_participants || []).map((p) => ({
          id: p.id,
          conversationId: p.conversation_id,
          userId: p.user_id,
          fullName: p.profiles?.full_name || 'User',
          avatarUrl: p.profiles?.avatar_url || null,
          username: p.profiles?.username || 'user',
          title: p.profiles?.title || null,
          activeMode: p.profiles?.active_mode,
          lastReadAt: p.last_read_at,
          joinedAt: p.joined_at,
        }));
        const otherParticipant = participants.find((p) => p.userId !== userId);

        sendJson(res, 200, {
          success: true,
          conversation: {
            id: rawConv.id,
            createdBy: rawConv.created_by,
            jobId: rawConv.job_id,
            proposalId: rawConv.proposal_id,
            contractId: rawConv.contract_id,
            title: rawConv.title || rawConv.jobs?.title || rawConv.contracts?.title || otherParticipant?.fullName || 'Conversation',
            lastMessageAt: rawConv.last_message_at,
            createdAt: rawConv.created_at,
            updatedAt: rawConv.updated_at,
            jobTitle: rawConv.jobs?.title || null,
            contract: rawConv.contracts || null,
            participants,
            otherParticipant,
          },
          messages: messagesRes.messages,
          hasMore: messagesRes.hasMore,
          nextCursor: messagesRes.nextCursor,
        });
        return;
      }

      // POST /messages/:conversationId
      const body = await readJsonBody(req);
      if (!body) {
        sendJson(res, 400, { error: 'Invalid JSON payload' });
        return;
      }

      const result = await sendMessageWithClient(supabase, userId, {
        conversationId,
        content: typeof body.content === 'string' ? body.content : '',
        messageType: 'text',
      });

      if (!result.success) {
        const err = result.error || '';
        const status = err.includes('Unauthorized') || err.includes('not a participant') ? 403 : 400;
        sendJson(res, status, { error: status === 403 ? 'Access denied' : err || 'Failed to send message' });
        return;
      }

      sendJson(res, 201, result);
      return;
    }

    // 8. POST /calls/start
    if (method === 'POST' && pathname === '/calls/start') {
      const body = await readJsonBody(req);
      if (!body) {
        sendJson(res, 400, { error: 'Invalid JSON payload' });
        return;
      }
      const conversationId = typeof body.conversationId === 'string' ? body.conversationId : '';
      const callType = body.callType;

      if (!UUID_REGEX.test(conversationId)) {
        sendJson(res, 400, { error: 'Invalid conversation ID' });
        return;
      }
      if (callType !== 'audio' && callType !== 'video') {
        sendJson(res, 400, { error: 'Invalid call type' });
        return;
      }

      const admin = getAdmin();
      const { data: participants, error: partError } = await admin
        .from('conversation_participants')
        .select('user_id, profiles:user_id ( id, full_name, avatar_url )')
        .eq('conversation_id', conversationId);

      if (partError || !participants || participants.length === 0) {
        sendJson(res, 400, { error: 'Conversation not found' });
        return;
      }

      const callerRow = participants.find((p) => p.user_id === userId);
      if (!callerRow) {
        sendJson(res, 403, { error: 'Unauthorized: not a participant in this conversation' });
        return;
      }

      const calleeRow = participants.find((p) => p.user_id !== userId);
      if (!calleeRow) {
        sendJson(res, 400, { error: 'No recipient found in this conversation' });
        return;
      }

      const callerProfile = Array.isArray(callerRow.profiles) ? callerRow.profiles[0] : callerRow.profiles;
      const calleeProfile = Array.isArray(calleeRow.profiles) ? calleeRow.profiles[0] : calleeRow.profiles;

      const staleCutoff = new Date(Date.now() - 60_000).toISOString();
      await admin
        .from('call_sessions')
        .update({ status: 'missed', ended_at: new Date().toISOString(), end_reason: 'missed' })
        .eq('status', 'ringing')
        .lt('started_at', staleCutoff)
        .or(`caller_id.eq.${userId},callee_id.eq.${userId},caller_id.eq.${calleeRow.user_id},callee_id.eq.${calleeRow.user_id}`);

      const { data: activeCalls, error: activeCallsError } = await admin
        .from('call_sessions')
        .select('id')
        .in('status', ['ringing', 'active'])
        .or(`caller_id.eq.${userId},callee_id.eq.${userId},caller_id.eq.${calleeRow.user_id},callee_id.eq.${calleeRow.user_id}`)
        .limit(1);

      if (activeCallsError) {
        sendJson(res, 503, { error: 'Calling service is temporarily unavailable. Please try again later.' });
        return;
      }
      if (activeCalls && activeCalls.length > 0) {
        sendJson(res, 409, { error: 'User is currently on another call' });
        return;
      }

      const { data: inserted, error: insertError } = await admin
        .from('call_sessions')
        .insert({
          conversation_id: conversationId,
          caller_id: userId,
          callee_id: calleeRow.user_id,
          call_type: callType,
          status: 'ringing',
        })
        .select('*')
        .single();

      if (insertError || !inserted) {
        if (insertError?.code === '23505') {
          sendJson(res, 409, { error: 'User is currently on another call' });
          return;
        }
        sendJson(res, 400, { error: 'Unable to start call right now. Please try again.' });
        return;
      }

      await sendNotification({
        userId: calleeRow.user_id,
        type: 'call_incoming',
        title: `Incoming ${callType} call`,
        message: `${callerProfile?.full_name || 'Participant'} is calling you.`,
        link: `/messages/${conversationId}`,
        metadata: { callId: inserted.id, conversationId, callType },
        idempotencyKey: `call:${inserted.id}:incoming`,
      });

      sendJson(res, 201, {
        success: true,
        callSession: {
          id: inserted.id,
          conversationId: inserted.conversation_id,
          callerId: inserted.caller_id,
          calleeId: inserted.callee_id,
          callerName: callerProfile?.full_name || 'Participant',
          callerAvatar: callerProfile?.avatar_url || null,
          calleeName: calleeProfile?.full_name || 'Participant',
          calleeAvatar: calleeProfile?.avatar_url || null,
          callType: inserted.call_type,
          status: inserted.status,
          startedAt: inserted.started_at,
          answeredAt: inserted.answered_at || null,
          endedAt: inserted.ended_at || null,
          durationSeconds: inserted.duration_seconds ?? null,
          endReason: inserted.end_reason || null,
        },
      });
      return;
    }

    // 9. POST /calls/:callId/answer
    const answerMatch = pathname.match(/^\/calls\/([^/]+)\/answer$/);
    if (method === 'POST' && answerMatch) {
      const callId = answerMatch[1];
      if (!UUID_REGEX.test(callId)) {
        sendJson(res, 400, { error: 'Invalid call ID' });
        return;
      }

      const admin = getAdmin();
      const { data: existing, error: findError } = await admin
        .from('call_sessions')
        .select('id, callee_id, status')
        .eq('id', callId)
        .maybeSingle();

      if (findError || !existing) {
        sendJson(res, 400, { error: 'Call session not found' });
        return;
      }
      if (existing.callee_id !== userId) {
        sendJson(res, 403, { error: 'Unauthorized to answer this call' });
        return;
      }
      if (existing.status !== 'ringing') {
        sendJson(res, 400, { error: 'Call is no longer ringing' });
        return;
      }

      const answeredAtIso = new Date().toISOString();
      const { error: updateError } = await admin
        .from('call_sessions')
        .update({ status: 'active', answered_at: answeredAtIso })
        .eq('id', callId)
        .eq('status', 'ringing');

      if (updateError) {
        sendJson(res, 400, { error: 'Unable to answer call right now. Please try again.' });
        return;
      }

      sendJson(res, 200, { success: true, answeredAt: answeredAtIso });
      return;
    }

    // 10. POST /calls/:callId/end
    const endMatch = pathname.match(/^\/calls\/([^/]+)\/end$/);
    if (method === 'POST' && endMatch) {
      const callId = endMatch[1];
      if (!UUID_REGEX.test(callId)) {
        sendJson(res, 400, { error: 'Invalid call ID' });
        return;
      }

      const body = await readJsonBody(req);
      const reason =
        body && typeof body.reason === 'string' &&
        ['hangup', 'declined', 'missed', 'cancelled', 'busy', 'network_error'].includes(body.reason)
          ? body.reason
          : 'hangup';

      const admin = getAdmin();
      const { data: existing, error: findError } = await admin
        .from('call_sessions')
        .select('*')
        .eq('id', callId)
        .maybeSingle();

      if (findError || !existing) {
        sendJson(res, 400, { error: 'Call session not found' });
        return;
      }
      if (existing.caller_id !== userId && existing.callee_id !== userId) {
        sendJson(res, 403, { error: 'Unauthorized to end this call' });
        return;
      }

      if (!['ringing', 'active'].includes(existing.status)) {
        sendJson(res, 200, {
          success: true,
          status: existing.status,
          durationSeconds: existing.duration_seconds ?? null,
        });
        return;
      }

      const endedAt = new Date();
      const endedAtIso = endedAt.toISOString();
      let nextStatus = 'ended';
      if (reason === 'declined' && existing.status === 'ringing') nextStatus = 'declined';
      else if (reason === 'missed' || (existing.status === 'ringing' && reason === 'cancelled')) nextStatus = 'missed';
      else if (reason === 'network_error' && existing.status === 'ringing') nextStatus = 'failed';

      const durationSeconds = existing.answered_at
        ? Math.max(0, Math.round((endedAt.getTime() - new Date(existing.answered_at).getTime()) / 1000))
        : null;

      const { data: updated, error: updateError } = await admin
        .from('call_sessions')
        .update({
          status: nextStatus,
          ended_at: endedAtIso,
          duration_seconds: durationSeconds,
          end_reason: reason,
        })
        .eq('id', callId)
        .in('status', ['ringing', 'active'])
        .select('*')
        .maybeSingle();

      if (!updated && !updateError) {
        sendJson(res, 200, { success: true, status: nextStatus, durationSeconds });
        return;
      }
      if (updateError) {
        sendJson(res, 400, { error: 'Unable to end call cleanly.' });
        return;
      }

      const summaryText = buildSystemCallSummary(
        existing.call_type as 'audio' | 'video',
        nextStatus,
        durationSeconds
      );
      const { data: sysMsgRow } = await admin
        .from('messages')
        .insert({
          conversation_id: existing.conversation_id,
          sender_id: existing.caller_id,
          content: summaryText,
          message_type: 'system',
        })
        .select('*')
        .single();

      sendJson(res, 200, {
        success: true,
        status: nextStatus,
        durationSeconds,
        systemMessage: sysMsgRow
          ? {
              id: sysMsgRow.id,
              conversationId: sysMsgRow.conversation_id,
              senderId: sysMsgRow.sender_id,
              senderName: 'System',
              senderAvatar: null,
              content: sysMsgRow.content,
              messageType: 'system',
              createdAt: sysMsgRow.created_at,
              updatedAt: sysMsgRow.updated_at,
              editedAt: null,
              deletedAt: null,
            }
          : undefined,
      });
      return;
    }

    // 11. POST /meetings/schedule
    if (method === 'POST' && pathname === '/meetings/schedule') {
      const body = await readJsonBody(req);
      if (!body) {
        sendJson(res, 400, { error: 'Invalid JSON payload' });
        return;
      }

      const proposalId = typeof body.proposalId === 'string' ? body.proposalId.trim() : '';
      const date = typeof body.date === 'string' ? body.date.trim() : '';
      const time = typeof body.time === 'string' ? body.time.trim() : '';
      if (!proposalId) {
        sendJson(res, 400, { error: 'Proposal ID is required.' });
        return;
      }
      if (!date) {
        sendJson(res, 400, { error: 'Meeting date is required.' });
        return;
      }
      if (!time) {
        sendJson(res, 400, { error: 'Meeting time is required.' });
        return;
      }

      const admin = getAdmin();
      const { data: proposal, error: propErr } = await admin
        .from('proposals')
        .select('id, job_id, freelancer_id, status')
        .eq('id', proposalId)
        .single();

      if (propErr || !proposal) {
        sendJson(res, 400, { error: 'Target proposal not found.' });
        return;
      }

      const { data: job, error: jobErr } = await admin
        .from('jobs')
        .select('id, client_id, company_id, title')
        .eq('id', proposal.job_id)
        .single();

      if (jobErr || !job) {
        sendJson(res, 400, { error: 'Parent job not found.' });
        return;
      }

      let isAuthorized = job.client_id === userId;
      if (!isAuthorized && job.company_id) {
        const { data: member } = await admin
          .from('company_members')
          .select('id, role')
          .eq('company_id', job.company_id)
          .eq('user_id', userId)
          .single();
        if (member && ['owner', 'admin', 'hiring_manager'].includes(member.role)) {
          isAuthorized = true;
        }
      }

      if (!isAuthorized) {
        sendJson(res, 403, { error: 'Only the job client or hiring manager can schedule a meeting.' });
        return;
      }

      if (proposal.status === 'submitted' || proposal.status === 'under_review') {
        await advanceProposal(proposal.id, authHeader);
      }

      const topic =
        typeof body.topic === 'string' && body.topic.trim()
          ? body.topic.trim()
          : 'Project Consultation & Scope Discussion';
      let formattedDate = date;
      let formattedTime = time;
      try {
        const dt = new Date(`${date}T${time}:00`);
        formattedDate = dt.toLocaleDateString('en-US', {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
          year: 'numeric',
        });
        formattedTime = dt.toLocaleTimeString('en-US', {
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
        });
      } catch {
        // Fallback to raw date/time
      }

      const { data: freelancerUser } = await admin.auth.admin.getUserById(proposal.freelancer_id);
      const { data: freelancerProfile } = await admin
        .from('profiles')
        .select('full_name')
        .eq('id', proposal.freelancer_id)
        .maybeSingle();
      const { data: clientProfile } = await admin
        .from('profiles')
        .select('full_name')
        .eq('id', userId)
        .maybeSingle();

      const freelancerEmail = freelancerUser?.user?.email;
      const freelancerName =
        freelancerProfile?.full_name ||
        freelancerUser?.user?.user_metadata?.full_name ||
        'Candidate';
      const clientName = clientProfile?.full_name || 'Client';
      const clientEmail = email;
      const conversationId = typeof body.conversationId === 'string' ? body.conversationId : undefined;

      if (freelancerEmail) {
        await dispatchEmail({
          eventType: 'meeting_scheduled',
          templateKey: 'meeting_scheduled_v1',
          recipientEmail: freelancerEmail,
          recipientUserId: proposal.freelancer_id,
          subject: `Meeting Scheduled: Consultation for "${job.title}"`,
          payload: {
            recipientName: freelancerName,
            organizerName: clientName,
            jobTitle: job.title,
            meetingTopic: topic,
            meetingDate: formattedDate,
            meetingTime: formattedTime,
            meetingTimezone: body.timezone || undefined,
            durationMinutes: body.durationMinutes || 30,
            platform: body.platform || 'Google Meet',
            meetingLink: body.meetingLink || undefined,
            notes: body.notes || undefined,
            conversationId,
            role: 'freelancer',
            accountState: 'existing_account',
          },
          relatedEntityId: conversationId || proposal.id,
          idempotencyKey: `email:meeting:${proposal.id}:${Date.now()}:freelancer`,
          immediate: true,
        });
      }

      if (clientEmail) {
        await dispatchEmail({
          eventType: 'meeting_scheduled',
          templateKey: 'meeting_scheduled_v1',
          recipientEmail: clientEmail,
          recipientUserId: userId,
          subject: `Meeting Confirmed: Consultation with ${freelancerName} for "${job.title}"`,
          payload: {
            recipientName: clientName,
            organizerName: clientName,
            jobTitle: job.title,
            meetingTopic: topic,
            meetingDate: formattedDate,
            meetingTime: formattedTime,
            meetingTimezone: body.timezone || undefined,
            durationMinutes: body.durationMinutes || 30,
            platform: body.platform || 'Google Meet',
            meetingLink: body.meetingLink || undefined,
            notes: body.notes || undefined,
            conversationId,
            role: 'client',
            accountState: 'existing_account',
          },
          relatedEntityId: conversationId || proposal.id,
          idempotencyKey: `email:meeting:${proposal.id}:${Date.now()}:client`,
          immediate: true,
        });
      }

      await sendNotification({
        userId: proposal.freelancer_id,
        type: 'proposal_status_updated',
        title: 'Consultation Meeting Scheduled',
        message: `${clientName} scheduled a consultation meeting with you for "${job.title}".`,
        link: conversationId ? `/messages/${conversationId}` : '/freelancer',
        metadata: {
          proposalId: proposal.id,
          meetingDate: formattedDate,
          meetingTime: formattedTime,
          meetingLink: body.meetingLink,
        },
      });

      sendJson(res, 200, { success: true });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  };
}
