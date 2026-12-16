import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createPublicClient,
  verifyBearerUser,
  type BearerVerificationResult,
} from '../../../packages/supabase-kit/src/index.ts';
import {
  ServiceHttpClient,
  logStructured,
} from '../../../packages/service-client/src/index.ts';
import type { ServiceHealthResponse } from '../../../packages/shared-types/src/index.ts';
import {
  listProposalsWithClient,
  submitProposalWithClient,
  shortlistProposalWithClient,
  declineProposalWithClient,
  saveProposalNotesWithClient,
  withdrawProposalWithClient,
  updateProposalStageWithClient,
} from '../../../lib/domain/proposal-management.ts';

const SERVICE_NAME = 'proposals-service';

export interface ProposalsServerDeps {
  env?: Record<string, string | undefined>;
  getPublicClient?: () => SupabaseClient;
  verifyBearer?: (authHeader: string | undefined) => Promise<BearerVerificationResult>;
  notify?: (payload: {
    userId: string;
    type: string;
    title: string;
    message: string;
    link?: string;
    metadata?: Record<string, unknown>;
    idempotencyKey?: string;
  }) => Promise<void>;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
}

function mapFailureStatus(code?: string): number {
  if (code === 'UNAUTHENTICATED') return 401;
  if (
    code === 'FORBIDDEN' ||
    code === 'SELF_APPLICATION_FORBIDDEN' ||
    code === 'ACCOUNT_SUSPENDED' ||
    code === 'FREELANCER_MODE_REQUIRED'
  ) {
    return 403;
  }
  if (code === 'NOT_FOUND' || code === 'JOB_NOT_FOUND') return 404;
  if (code === 'DUPLICATE_PROPOSAL') return 409;
  if (
    code === 'TERMINAL_STATE_LOCKED' ||
    code === 'INVALID_TRANSITION' ||
    code === 'JOB_NOT_PUBLISHED'
  ) {
    return 422;
  }
  return 400;
}

export function createProposalsHandler(deps: ProposalsServerDeps = {}) {
  const env = deps.env || process.env;
  const getPublic = () => (deps.getPublicClient ? deps.getPublicClient() : createPublicClient(env));
  const verifyUser = (auth?: string) =>
    deps.verifyBearer ? deps.verifyBearer(auth) : verifyBearerUser(auth, env);

  const sendNotificationBestEffort = async (payload: {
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
    const notifyUrl = env.NOTIFICATIONS_SERVICE_URL?.trim();
    const internalSecret = env.INTERNAL_SERVICE_SECRET?.trim();
    if (!notifyUrl || !internalSecret) return;

    const client = new ServiceHttpClient({
      baseUrl: notifyUrl,
      timeoutMs: 1500,
      serviceToken: internalSecret,
      serviceName: SERVICE_NAME,
    });
    await client.requestJsonSafe('/internal/notifications', {
      method: 'POST',
      body: payload,
    });
  };

  return async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'GET' && pathname === '/health') {
      const body: ServiceHealthResponse = {
        status: 'ok',
        service: SERVICE_NAME,
        timestamp: new Date().toISOString(),
        uptimeSeconds: Math.floor(process.uptime()),
      };
      sendJson(res, 200, body);
      return;
    }

    if (method === 'GET' && pathname === '/ready') {
      try {
        const supabase = getPublic();
        const { error } = await supabase.from('jobs').select('id').limit(1);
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

    // All /proposals routes require authenticated user JWT
    const auth = await verifyUser(req.headers.authorization);
    if (!auth.ok) {
      sendJson(res, 401, { success: false, error: auth.error, code: 'UNAUTHENTICATED' });
      return;
    }

    // GET /proposals
    if (method === 'GET' && pathname === '/proposals') {
      try {
        const jobId = url.searchParams.get('jobId') || undefined;
        const asRole = (url.searchParams.get('as') as 'freelancer' | 'client') || undefined;
        const statusParam = url.searchParams.get('status') || undefined;
        const pipelineTab =
          (url.searchParams.get('pipelineTab') as
            | 'all'
            | 'shortlisted'
            | 'interviewing'
            | 'archived') || undefined;
        const isShortlisted = url.searchParams.has('isShortlisted')
          ? url.searchParams.get('isShortlisted') === 'true'
          : undefined;

        const result = await listProposalsWithClient(
          auth.context.supabase,
          auth.context.userId,
          {
            jobId,
            as: asRole,
            status: statusParam as never,
            isShortlisted,
            pipelineTab,
          }
        );

        if (!result.success) {
          sendJson(res, mapFailureStatus(result.code), {
            error: result.error,
            code: result.code,
          });
          return;
        }

        sendJson(res, 200, result);
      } catch (err: unknown) {
        logStructured('error', SERVICE_NAME, 'list_proposals_error', {
          error: err instanceof Error ? err.message : String(err),
        });
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : 'Failed to fetch proposals',
        });
      }
      return;
    }

    // POST /proposals
    if (method === 'POST' && pathname === '/proposals') {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: 'Invalid request payload' });
        return;
      }

      const result = await submitProposalWithClient(
        auth.context.supabase,
        auth.context.userId,
        {
          jobId: String(body.jobId || ''),
          bidAmount: Number(body.bidAmount),
          rateType: body.rateType as 'fixed' | 'hourly',
          deliveryDays:
            body.deliveryDays !== undefined ? Number(body.deliveryDays) : undefined,
          coverLetter: String(body.coverLetter || ''),
        }
      );

      if (!result.success) {
        sendJson(res, mapFailureStatus(result.code), {
          error: result.error || 'Failed to submit proposal',
          code: result.code,
        });
        return;
      }

      if (result.proposal?.jobId) {
        const { data: jobRow } = await auth.context.supabase
          .from('jobs')
          .select('client_id')
          .eq('id', result.proposal.jobId)
          .maybeSingle();
        if (jobRow?.client_id) {
          await sendNotificationBestEffort({
            userId: jobRow.client_id,
            type: 'proposal_received',
            title: 'New Proposal Received',
            message: `You received a new proposal for "${result.proposal.jobTitle || 'your job'}".`,
            link: `/client?jobId=${result.proposal.jobId}`,
            metadata: { proposalId: result.proposal.id, jobId: result.proposal.jobId },
            idempotencyKey: `proposal_received:${result.proposal.id}`,
          });
        }
      }

      sendJson(res, 201, { success: true, proposal: result.proposal });
      return;
    }

    // PATCH /proposals/:id
    if (method === 'PATCH' && pathname.startsWith('/proposals/')) {
      const id = decodeURIComponent(pathname.slice('/proposals/'.length)).trim();
      if (!id) {
        sendJson(res, 400, { error: 'Proposal ID is required' });
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: 'Invalid request' });
        return;
      }

      // 1. Shortlist toggle
      if (body.action === 'toggle_shortlist' || typeof body.isShortlisted === 'boolean') {
        const isShortlisted =
          typeof body.isShortlisted === 'boolean' ? body.isShortlisted : true;
        const resShortlist = await shortlistProposalWithClient(
          auth.context.supabase,
          auth.context.userId,
          id,
          isShortlisted
        );
        if (!resShortlist.success) {
          sendJson(res, mapFailureStatus(resShortlist.code), {
            error: resShortlist.error || 'Failed to update shortlist',
            code: resShortlist.code,
          });
          return;
        }
        sendJson(res, 200, { success: true, isShortlisted });
        return;
      }

      // 2. Decline with reason
      if (body.action === 'decline') {
        const resDecline = await declineProposalWithClient(
          auth.context.supabase,
          auth.context.userId,
          id,
          typeof body.reason === 'string' ? body.reason : undefined
        );
        if (!resDecline.success) {
          sendJson(res, mapFailureStatus(resDecline.code), {
            error: resDecline.error || 'Failed to decline proposal',
            code: resDecline.code,
          });
          return;
        }
        sendJson(res, 200, { success: true, status: 'rejected' });
        return;
      }

      // 3. Save internal notes
      if (body.action === 'set_notes' && typeof body.notes === 'string') {
        const resNotes = await saveProposalNotesWithClient(
          auth.context.supabase,
          auth.context.userId,
          id,
          body.notes
        );
        if (!resNotes.success) {
          sendJson(res, mapFailureStatus(resNotes.code), {
            error: resNotes.error || 'Failed to save notes',
            code: resNotes.code,
          });
          return;
        }
        sendJson(res, 200, { success: true, notes: body.notes });
        return;
      }

      // 4. Default: status update
      if (!body.status || typeof body.status !== 'string') {
        sendJson(res, 400, {
          error: 'Target status string or valid action is required',
        });
        return;
      }

      const targetStatus = body.status.trim();
      const result =
        targetStatus === 'withdrawn'
          ? await withdrawProposalWithClient(auth.context.supabase, auth.context.userId, id)
          : await updateProposalStageWithClient(
              auth.context.supabase,
              auth.context.userId,
              id,
              targetStatus as 'under_review' | 'interviewing'
            );

      if (!result.success) {
        sendJson(res, mapFailureStatus(result.code), {
          error: result.error || 'Failed to update proposal status',
          code: result.code,
        });
        return;
      }

      if (result.proposal?.freelancerId) {
        await sendNotificationBestEffort({
          userId: result.proposal.freelancerId,
          type: 'proposal_under_review',
          title: 'Proposal Status Updated',
          message: `Your proposal status changed to "${targetStatus}".`,
          link: `/freelancer`,
          metadata: { proposalId: result.proposal.id, status: targetStatus },
          idempotencyKey: `proposal_status:${result.proposal.id}:${targetStatus}`,
        });
      }

      sendJson(res, 200, { success: true, proposal: result.proposal });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  };
}
