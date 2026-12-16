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
  getContractsForUser,
  mapContractRow,
  type SupabaseContractRow,
} from '../../../lib/domain/contracts.ts';
import { getPublicProfilesMap } from '../../../lib/domain/public-profiles.ts';
import type { ContractStatus } from '../../../lib/types.ts';

const SERVICE_NAME = 'contracts-service';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ContractsServerDeps {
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
  sendSystemMessage?: (payload: {
    contractId: string;
    senderId: string;
    content: string;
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

function mapMilestoneRow(raw: Record<string, unknown>) {
  return {
    id: raw.id,
    contractId: raw.contract_id,
    clientId: raw.client_id,
    freelancerId: raw.freelancer_id,
    title: raw.title,
    description: raw.description,
    amount: Number(raw.amount),
    currency: raw.currency,
    sequenceOrder: raw.sequence_order,
    dueDate: raw.due_date || null,
    status: raw.status,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

function mapDeliveryRow(raw: Record<string, unknown>) {
  return {
    id: raw.id,
    milestoneId: raw.milestone_id,
    freelancerId: raw.freelancer_id,
    deliveryNotes: raw.delivery_notes,
    attachments: Array.isArray(raw.attachments) ? raw.attachments : [],
    submittedAt: raw.submitted_at,
    reviewStatus: raw.review_status,
    clientFeedback: raw.client_feedback || null,
    reviewedBy: raw.reviewed_by || null,
    reviewedAt: raw.reviewed_at || null,
    version: raw.version,
    createdAt: raw.created_at,
  };
}

export function createContractsHandler(deps: ContractsServerDeps = {}) {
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

  const sendSystemMessageBestEffort = async (payload: {
    contractId: string;
    senderId: string;
    content: string;
  }) => {
    if (deps.sendSystemMessage) {
      await deps.sendSystemMessage(payload).catch(() => undefined);
      return;
    }
    const messagingUrl = env.MESSAGING_SERVICE_URL?.trim();
    const webInternalUrl = env.WEB_INTERNAL_URL?.trim();
    const internalSecret = env.INTERNAL_SERVICE_SECRET?.trim();
    if (!internalSecret) return;

    if (messagingUrl) {
      const msgClient = new ServiceHttpClient({
        baseUrl: messagingUrl,
        timeoutMs: 1500,
        serviceToken: internalSecret,
        serviceName: SERVICE_NAME,
      });
      const res = await msgClient.requestJsonSafe('/internal/system-message', {
        method: 'POST',
        body: payload,
      });
      if (res.ok || !res.degraded) return;
    }

    if (!webInternalUrl) return;
    const client = new ServiceHttpClient({
      baseUrl: webInternalUrl,
      timeoutMs: 1500,
      serviceToken: internalSecret,
      serviceName: SERVICE_NAME,
    });
    await client.requestJsonSafe('/api/internal/contracts/system-message', {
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
        const { error } = await supabase.from('contracts').select('id').limit(1);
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

    // All /contracts and /milestones endpoints require authenticated Bearer JWT
    const auth = await verifyUser(req.headers.authorization);
    if (!auth.ok) {
      sendJson(res, 401, { error: auth.error, code: 'UNAUTHENTICATED' });
      return;
    }

    // GET /contracts
    if (method === 'GET' && pathname === '/contracts') {
      const as = (url.searchParams.get('as') as 'freelancer' | 'client') || undefined;
      const status = (url.searchParams.get('status') as ContractStatus) || undefined;
      const jobId = url.searchParams.get('jobId') || undefined;
      const proposalId = url.searchParams.get('proposalId') || undefined;

      const result = await getContractsForUser(auth.context.supabase, auth.context.userId, {
        as,
        status,
        jobId,
        proposalId,
      });

      if (!result.success) {
        sendJson(res, result.code === 'UNAUTHENTICATED' ? 401 : 400, {
          error: result.error,
          code: result.code,
        });
        return;
      }

      sendJson(res, 200, {
        success: true,
        contracts: result.contracts,
        total: result.total,
      });
      return;
    }

    // GET|POST /contracts/:id/milestones
    const milestonesMatch = pathname.match(/^\/contracts\/([^/]+)\/milestones$/);
    if (milestonesMatch) {
      const contractId = decodeURIComponent(milestonesMatch[1]).trim();
      if (!UUID_REGEX.test(contractId)) {
        sendJson(res, 400, { error: 'Invalid contract ID format.', code: 'INVALID_ID' });
        return;
      }

      if (method === 'GET') {
        const { data, error } = await auth.context.supabase
          .from('contract_milestones')
          .select(`
            id, contract_id, client_id, freelancer_id, title, description,
            amount, currency, sequence_order, due_date, status, created_at, updated_at,
            milestone_deliveries (
              id, milestone_id, freelancer_id, delivery_notes, attachments,
              submitted_at, review_status, client_feedback, reviewed_by, reviewed_at,
              version, created_at
            )
          `)
          .eq('contract_id', contractId)
          .order('sequence_order', { ascending: true });

        if (error) {
          sendJson(res, 400, { error: error.message, code: error.code });
          return;
        }

        const rows = (data as Array<Record<string, unknown>>) || [];
        const milestones = rows.map((r) => ({
          ...mapMilestoneRow(r),
          deliveries: Array.isArray(r.milestone_deliveries)
            ? (r.milestone_deliveries as Array<Record<string, unknown>>).map(mapDeliveryRow)
            : [],
        }));

        sendJson(res, 200, { success: true, milestones });
        return;
      }

      if (method === 'POST') {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch {
          sendJson(res, 400, { error: 'Invalid request body' });
          return;
        }

        const title = typeof body.title === 'string' ? body.title.trim() : '';
        const amount = Number(body.amount);
        if (title.length < 3) {
          sendJson(res, 400, {
            error: 'Milestone title must be at least 3 characters.',
            code: 'INVALID_INPUT',
          });
          return;
        }
        if (Number.isNaN(amount) || amount <= 0) {
          sendJson(res, 400, {
            error: 'Milestone amount must be a positive number.',
            code: 'INVALID_INPUT',
          });
          return;
        }

        const { data: contract, error: cErr } = await auth.context.supabase
          .from('contracts')
          .select('id, contract_type, fixed_price, status')
          .eq('id', contractId)
          .maybeSingle();

        if (cErr || !contract) {
          sendJson(res, 404, { error: 'Contract not found or inaccessible.', code: 'NOT_FOUND' });
          return;
        }
        if (contract.contract_type !== 'fixed' || contract.status === 'cancelled') {
          sendJson(res, 400, {
            error: 'Milestones can only be created on active fixed-price contracts.',
            code: 'INELIGIBLE_CONTRACT',
          });
          return;
        }

        const { data: existingMilestones } = await auth.context.supabase
          .from('contract_milestones')
          .select('amount, status')
          .eq('contract_id', contractId)
          .neq('status', 'cancelled');

        const totalAllocated = (existingMilestones || []).reduce(
          (acc, m) => acc + Number(m.amount),
          0
        );
        const fixedBudget = Number(contract.fixed_price) || 0;
        const remainingBudget = Math.max(0, fixedBudget - totalAllocated);
        if (fixedBudget > 0 && totalAllocated + amount > fixedBudget + 0.009) {
          if (body.expandContractBudget === true) {
            sendJson(res, 403, {
              error:
                'Budget expansion requires privileged contract update and must run via the web execution path.',
              code: 'PRIVILEGED_BUDGET_EXPANSION_REQUIRED',
            });
            return;
          }
          sendJson(res, 400, {
            error: `Milestone amount ($${amount.toFixed(2)}) exceeds remaining contract budget ($${remainingBudget.toFixed(2)} remaining of $${fixedBudget.toFixed(2)}).`,
            code: 'BUDGET_EXCEEDED',
          });
          return;
        }

        const { data, error } = await auth.context.supabase.rpc('create_milestone', {
          p_contract_id: contractId,
          p_title: title,
          p_description: typeof body.description === 'string' ? body.description.trim() : '',
          p_amount: amount,
          p_due_date: typeof body.dueDate === 'string' ? body.dueDate : null,
        });

        if (error) {
          sendJson(res, error.code === '42501' ? 403 : 400, {
            error: error.message,
            code: error.code,
          });
          return;
        }

        sendJson(res, 201, {
          success: true,
          milestone: mapMilestoneRow(data as Record<string, unknown>),
        });
        return;
      }
    }

    // GET /contracts/:id
    const contractMatch = pathname.match(/^\/contracts\/([^/]+)$/);
    if (method === 'GET' && contractMatch) {
      const contractId = decodeURIComponent(contractMatch[1]).trim();
      if (!UUID_REGEX.test(contractId)) {
        sendJson(res, 400, { error: 'Invalid contract ID format.', code: 'INVALID_ID' });
        return;
      }

      const { data, error } = await auth.context.supabase
        .from('contracts')
        .select(`
          id, proposal_id, job_id, client_id, company_id, freelancer_id, contract_type,
          title, hourly_rate, fixed_price, weekly_hour_limit, allow_manual_time, status,
          offer_message, offer_expires_at, offer_accepted_at, offer_declined_at, declined_reason,
          created_at, updated_at, jobs (id, title), companies (id, name)
        `)
        .eq('id', contractId)
        .maybeSingle();

      if (error) {
        sendJson(res, 400, { error: `Database error: ${error.message}`, code: error.code });
        return;
      }
      if (!data) {
        sendJson(res, 404, { error: 'Contract not found or unauthorized.', code: 'NOT_FOUND' });
        return;
      }

      const row = data as unknown as SupabaseContractRow;
      const publicProfiles = await getPublicProfilesMap(auth.context.supabase, [
        row.client_id,
        row.freelancer_id,
      ]);

      sendJson(res, 200, {
        success: true,
        contract: mapContractRow(row, publicProfiles),
      });
      return;
    }

    // PATCH /milestones/:id (start_work only)
    const milestonePatchMatch = pathname.match(/^\/milestones\/([^/]+)$/);
    if (method === 'PATCH' && milestonePatchMatch) {
      const milestoneId = decodeURIComponent(milestonePatchMatch[1]).trim();
      if (!UUID_REGEX.test(milestoneId)) {
        sendJson(res, 400, { error: 'Invalid milestone ID format.', code: 'INVALID_ID' });
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: 'Invalid request body' });
        return;
      }
      if (body.action !== 'start_work') {
        sendJson(res, 400, {
          error: 'contracts-service only supports action "start_work".',
        });
        return;
      }

      const { data, error } = await auth.context.supabase.rpc('start_milestone_work', {
        p_milestone_id: milestoneId,
      });

      if (error) {
        sendJson(res, error.code === '42501' ? 403 : 400, {
          error: error.message,
          code: error.code,
        });
        return;
      }

      sendJson(res, 200, {
        success: true,
        milestone: mapMilestoneRow(data as Record<string, unknown>),
      });
      return;
    }

    // GET|POST /milestones/:id/deliveries
    const deliveriesMatch = pathname.match(/^\/milestones\/([^/]+)\/deliveries$/);
    if (deliveriesMatch) {
      const milestoneId = decodeURIComponent(deliveriesMatch[1]).trim();
      if (!UUID_REGEX.test(milestoneId)) {
        sendJson(res, 400, { error: 'Invalid milestone ID format.', code: 'INVALID_ID' });
        return;
      }

      if (method === 'GET') {
        const { data, error } = await auth.context.supabase
          .from('milestone_deliveries')
          .select('*')
          .eq('milestone_id', milestoneId)
          .order('version', { ascending: false });

        if (error) {
          sendJson(res, 400, { error: error.message, code: error.code });
          return;
        }
        sendJson(res, 200, {
          success: true,
          deliveries: ((data as Array<Record<string, unknown>>) || []).map(mapDeliveryRow),
        });
        return;
      }

      if (method === 'POST') {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch {
          sendJson(res, 400, { error: 'Invalid request body' });
          return;
        }
        const notes = typeof body.deliveryNotes === 'string' ? body.deliveryNotes.trim() : '';
        if (notes.length < 5) {
          sendJson(res, 400, {
            error: 'Please provide detailed delivery notes (minimum 5 characters).',
            code: 'INVALID_INPUT',
          });
          return;
        }

        const rawAtt = Array.isArray(body.attachments) ? body.attachments : [];
        const attachments = rawAtt
          .map((a) => {
            const item = a && typeof a === 'object' ? (a as Record<string, unknown>) : {};
            return {
              title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : 'Deliverable Link',
              url: typeof item.url === 'string' ? item.url.trim() : '',
              type: typeof item.type === 'string' ? item.type : 'link',
            };
          })
          .filter((a) => Boolean(a.url));

        const { data, error } = await auth.context.supabase.rpc('submit_milestone_delivery', {
          p_milestone_id: milestoneId,
          p_delivery_notes: notes,
          p_attachments: attachments,
        });

        if (error) {
          sendJson(res, error.code === '42501' ? 403 : 400, {
            error: error.message,
            code: error.code,
          });
          return;
        }

        const rawDelivery = data as Record<string, unknown>;
        const { data: milestoneInfo } = await auth.context.supabase
          .from('contract_milestones')
          .select('id, contract_id, client_id, title')
          .eq('id', milestoneId)
          .maybeSingle();

        if (milestoneInfo?.client_id) {
          await sendNotificationBestEffort({
            userId: milestoneInfo.client_id,
            type: 'milestone_work_submitted',
            title: 'Deliverables Submitted',
            message: `Work has been submitted for milestone "${milestoneInfo.title || 'Milestone'}". Please review deliverables.`,
            link: `/contracts/${milestoneInfo.contract_id}`,
            metadata: {
              milestoneId: milestoneInfo.id,
              contractId: milestoneInfo.contract_id,
              deliveryId: rawDelivery.id,
            },
            idempotencyKey: `milestone_delivery:${rawDelivery.id}`,
          });

          await sendSystemMessageBestEffort({
            contractId: milestoneInfo.contract_id,
            senderId: auth.context.userId,
            content: `🚀 Work Submitted for Milestone "${milestoneInfo.title || 'Milestone'}": Deliverables submitted for client review.`,
          });
        }

        sendJson(res, 201, { success: true, delivery: mapDeliveryRow(rawDelivery) });
        return;
      }
    }

    // POST /milestones/:id/revision
    const revisionMatch = pathname.match(/^\/milestones\/([^/]+)\/revision$/);
    if (method === 'POST' && revisionMatch) {
      const milestoneId = decodeURIComponent(revisionMatch[1]).trim();
      if (!UUID_REGEX.test(milestoneId)) {
        sendJson(res, 400, { error: 'Invalid milestone ID format.', code: 'INVALID_ID' });
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: 'Invalid request body' });
        return;
      }
      const feedback = typeof body.feedback === 'string' ? body.feedback.trim() : '';
      if (feedback.length < 5) {
        sendJson(res, 400, {
          error: 'Please describe the requested changes clearly (minimum 5 characters).',
          code: 'INVALID_INPUT',
        });
        return;
      }

      const { data, error } = await auth.context.supabase.rpc('request_milestone_revision', {
        p_milestone_id: milestoneId,
        p_feedback: feedback,
        p_delivery_id: typeof body.deliveryId === 'string' ? body.deliveryId : null,
      });

      if (error) {
        sendJson(res, error.code === '42501' ? 403 : 400, {
          error: error.message,
          code: error.code,
        });
        return;
      }

      const rawMilestone = data as Record<string, unknown>;
      if (typeof rawMilestone.freelancer_id === 'string') {
        await sendNotificationBestEffort({
          userId: rawMilestone.freelancer_id,
          type: 'milestone_revision_requested',
          title: 'Revision Requested',
          message: `Client requested revisions for milestone "${String(rawMilestone.title || 'Milestone')}".`,
          link: `/contracts/${String(rawMilestone.contract_id)}`,
          metadata: { milestoneId: rawMilestone.id, contractId: rawMilestone.contract_id },
          idempotencyKey: `milestone_revision:${rawMilestone.id}:${rawMilestone.updated_at || Date.now()}`,
        });
      }

      if (typeof rawMilestone.contract_id === 'string') {
        await sendSystemMessageBestEffort({
          contractId: rawMilestone.contract_id,
          senderId: auth.context.userId,
          content: `🔄 Revision Requested for Milestone "${String(rawMilestone.title || 'Milestone')}": Client requested revisions.`,
        });
      }

      sendJson(res, 200, { success: true, milestone: mapMilestoneRow(rawMilestone) });
      return;
    }

    logStructured('warn', SERVICE_NAME, 'route_not_found', { method, pathname });
    sendJson(res, 404, { error: 'Not found' });
  };
}
