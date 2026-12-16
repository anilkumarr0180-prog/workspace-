import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  CreateNotificationSchema,
  GetNotificationsQuerySchema,
  type CreateNotificationPayload,
  type ServiceHealthResponse,
  type SharedNotificationItem,
} from '../../../packages/shared-types/src/index.ts';
import {
  verifyBearerUser,
  type BearerVerificationResult,
} from '../../../packages/supabase-kit/src/index.ts';
import { createServiceAdminClient } from '../../../packages/supabase-kit/src/admin.ts';
import { logStructured } from '../../../packages/service-client/src/index.ts';
import { sendEmail } from '../../../lib/email/service.ts';

const SERVICE_NAME = 'notifications-service';

export interface NotificationsServerDeps {
  env?: Record<string, string | undefined>;
  verifyBearer?: (authHeader: string | undefined) => Promise<BearerVerificationResult>;
  getAdminClient?: () => SupabaseClient;
  dispatchEmail?: (payload: CreateNotificationPayload) => Promise<void>;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function isAuthorizedInternalCall(
  provided: string | string[] | undefined,
  expectedSecret: string | undefined
): boolean {
  if (!expectedSecret || !expectedSecret.trim()) return false;
  const token = Array.isArray(provided) ? provided[0] : provided;
  if (!token || !token.trim()) return false;

  const expectedBuf = Buffer.from(expectedSecret.trim());
  const providedBuf = Buffer.from(token.trim());
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

async function defaultDispatchEmail(
  admin: SupabaseClient,
  input: CreateNotificationPayload,
  env: Record<string, string | undefined>
): Promise<void> {
  try {
    const { data: userData, error: uErr } = await admin.auth.admin.getUserById(input.userId);
    if (uErr || !userData?.user?.email) return;

    const recipientEmail = userData.user.email;
    const recipientName =
      userData.user.user_metadata?.full_name ||
      userData.user.user_metadata?.name ||
      'Workspace Member';
    const baseUrl = env.NEXT_PUBLIC_APP_URL || 'https://workspace-inky-six.vercel.app';
    const actionUrl = input.link
      ? input.link.startsWith('http')
        ? input.link
        : `${baseUrl}${input.link}`
      : baseUrl;

    await sendEmail({
      to: recipientEmail,
      subject: `[Workspace] ${input.title}`,
      html: `<p>Hello <strong>${recipientName}</strong>,</p><p><strong>${input.title}</strong></p><p>${input.message}</p><p><a href="${actionUrl}">View Details in Workspace</a></p>`,
      text: `Workspace Notification: ${input.title}\n\nHello ${recipientName},\n\n${input.message}\n\nView details: ${actionUrl}`,
      from: env.SMTP_FROM || 'Workspace Notifications <notifications@workspace.com>',
    });
  } catch (err: unknown) {
    logStructured('warn', SERVICE_NAME, 'notification_email_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function createNotificationsHandler(deps: NotificationsServerDeps = {}) {
  const env = deps.env || process.env;

  return async function handleRequest(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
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

    if (method === 'GET' && pathname === '/notifications') {
      const auth = deps.verifyBearer
        ? await deps.verifyBearer(req.headers.authorization)
        : await verifyBearerUser(req.headers.authorization, env);

      if (!auth.ok) {
        sendJson(res, 401, { success: false, error: auth.error });
        return;
      }

      const parsedQuery = GetNotificationsQuerySchema.safeParse({
        limit: url.searchParams.get('limit') ?? undefined,
        offset: url.searchParams.get('offset') ?? undefined,
        unreadOnly: url.searchParams.get('unreadOnly') ?? undefined,
      });
      if (!parsedQuery.success) {
        sendJson(res, 400, { success: false, error: 'Invalid query parameters.' });
        return;
      }

      const { limit, offset, unreadOnly } = parsedQuery.data;
      let query = auth.context.supabase
        .from('notifications')
        .select('id, user_id, type, title, message, link, read, read_at, metadata, created_at, updated_at')
        .eq('user_id', auth.context.userId)
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1);

      if (unreadOnly) {
        query = query.eq('read', false);
      }

      const [rowsRes, countRes] = await Promise.all([
        query,
        auth.context.supabase
          .from('notifications')
          .select('*', { count: 'exact', head: true })
          .eq('user_id', auth.context.userId)
          .eq('read', false),
      ]);

      if (rowsRes.error) {
        sendJson(res, 500, { success: false, error: rowsRes.error.message });
        return;
      }

      const notifications: SharedNotificationItem[] = (rowsRes.data || []).map((row) => ({
        id: row.id,
        userId: row.user_id,
        type: row.type,
        title: row.title,
        message: row.message,
        link: row.link || null,
        read: Boolean(row.read),
        readAt: row.read_at || null,
        metadata: row.metadata || {},
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));

      sendJson(res, 200, {
        success: true,
        notifications,
        totalUnread: countRes.count || 0,
      });
      return;
    }

    if (method === 'POST' && pathname === '/internal/notifications') {
      if (!isAuthorizedInternalCall(req.headers['x-internal-service-token'], env.INTERNAL_SERVICE_SECRET)) {
        sendJson(res, 401, { success: false, error: 'Unauthorized internal service call.' });
        return;
      }

      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { success: false, error: 'Invalid JSON body.' });
        return;
      }

      const parsed = CreateNotificationSchema.safeParse(rawBody);
      if (!parsed.success) {
        sendJson(res, 400, {
          success: false,
          error: parsed.error.issues[0]?.message || 'Validation failed.',
        });
        return;
      }

      const input = parsed.data;
      try {
        const admin = deps.getAdminClient
          ? deps.getAdminClient()
          : createServiceAdminClient(env);

        const insertPayload: Record<string, unknown> = {
          user_id: input.userId,
          type: input.type,
          title: input.title,
          message: input.message,
          link: input.link || null,
          metadata: input.metadata || {},
        };
        if (input.idempotencyKey) {
          insertPayload.idempotency_key = input.idempotencyKey;
        }

        const { data, error } = await admin
          .from('notifications')
          .insert(insertPayload)
          .select('id')
          .single();

        if (error) {
          if (error.code === '23505') {
            sendJson(res, 200, { success: true, deduplicated: true });
            return;
          }
          sendJson(res, 500, { success: false, error: error.message });
          return;
        }

        const emailTask = deps.dispatchEmail
          ? deps.dispatchEmail(input)
          : defaultDispatchEmail(admin, input, env);
        await emailTask.catch(() => undefined);

        logStructured('info', SERVICE_NAME, 'notification_created', {
          notificationId: data?.id,
          userId: input.userId,
          type: input.type,
        });
        sendJson(res, 201, { success: true, id: data?.id });
        return;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Notification creation failed';
        logStructured('error', SERVICE_NAME, 'notification_create_error', { error: msg });
        sendJson(res, 500, { success: false, error: msg });
        return;
      }
    }

    sendJson(res, 404, { error: 'Not found' });
  };
}
