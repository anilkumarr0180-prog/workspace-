import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SupabaseClient } from '@supabase/supabase-js';
import type Stripe from 'stripe';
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
import { getStripeClient, getStripeWebhookSecret } from '../../../lib/stripe.ts';
import {
  getRazorpayConfig,
  getRazorpayClient,
  verifyRazorpayPaymentSignature,
  extractPaymentErrorMessage,
} from '../../../lib/razorpay.ts';

import {
  processStripeWebhook,
  processRazorpayWebhook,
} from '../../../lib/payments/webhook-handlers.ts';

const SERVICE_NAME = 'billing-service';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BillingServerDeps {
  env?: Record<string, string | undefined>;
  verifyBearer?: (authHeader: string | undefined) => Promise<BearerVerificationResult>;
  getAdminClient?: () => SupabaseClient;
  constructStripeEvent?: (rawBody: string, sig: string, secret: string) => Stripe.Event;
  verifyRazorpayWebhook?: (rawBody: string, sig: string) => boolean;
  isRazorpayWebhookConfigured?: () => boolean;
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
  initiateTimesheetPayout?: (timesheetId: string) => Promise<void>;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createBillingHandler(deps: BillingServerDeps = {}) {
  const env = deps.env || process.env;
  const verifyUser = (auth?: string) =>
    deps.verifyBearer ? deps.verifyBearer(auth) : verifyBearerUser(auth, env);
  const getAdmin = () => (deps.getAdminClient ? deps.getAdminClient() : getAdminSupabaseClient());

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
    await client.requestJsonSafe('/internal/notifications', { method: 'POST', body: payload });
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
    const webUrl = env.WEB_INTERNAL_URL?.trim();
    const internalSecret = env.INTERNAL_SERVICE_SECRET?.trim();
    if (!webUrl || !internalSecret) return;
    const client = new ServiceHttpClient({
      baseUrl: webUrl,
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
        const { error } = await admin.from('webhook_events').select('id').limit(1);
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

    // 1. POST /webhooks/stripe (Raw body + Stripe signature verification)
    if (method === 'POST' && pathname === '/webhooks/stripe') {
      const sigHeader = req.headers['stripe-signature'];
      const signature = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;
      const rawBody = await readRawBody(req);
      const result = await processStripeWebhook(rawBody, signature, {
        env,
        getAdminClient: getAdmin,
        constructEvent: deps.constructStripeEvent,
        initiateTimesheetPayout: deps.initiateTimesheetPayout,
      });
      logStructured(result.status >= 500 ? 'error' : 'info', SERVICE_NAME, 'stripe_webhook_handled', {
        status: result.status,
      });
      sendJson(res, result.status, result.body);
      return;
    }

    // 2. POST /webhooks/razorpay (Raw body + HMAC-SHA256 signature verification)
    if (method === 'POST' && pathname === '/webhooks/razorpay') {
      const sigHeader = req.headers['x-razorpay-signature'];
      const signature = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;
      const rawBody = await readRawBody(req);
      const result = await processRazorpayWebhook(rawBody, signature, {
        env,
        getAdminClient: getAdmin,
        isConfigured: deps.isRazorpayWebhookConfigured,
        verifySignature: deps.verifyRazorpayWebhook,
        initiateTimesheetPayout: deps.initiateTimesheetPayout,
      });
      logStructured(result.status >= 500 ? 'error' : 'info', SERVICE_NAME, 'razorpay_webhook_handled', {
        status: result.status,
      });
      sendJson(res, result.status, result.body);
      return;
    }

    // All remaining endpoints require authenticated Bearer JWT
    const auth = await verifyUser(req.headers.authorization);
    if (!auth.ok) {
      sendJson(res, 401, { error: auth.error, code: 'UNAUTHENTICATED' });
      return;
    }

    // 3. POST /payments/razorpay/order
    if (method === 'POST' && pathname === '/payments/razorpay/order') {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse((await readRawBody(req)) || '{}');
      } catch {
        sendJson(res, 400, { error: 'Invalid request payload' });
        return;
      }

      const milestoneId = typeof body.milestoneId === 'string' ? body.milestoneId.trim() : '';
      if (!UUID_REGEX.test(milestoneId)) {
        sendJson(res, 400, { error: 'Invalid milestone ID format.', code: 'INVALID_ID' });
        return;
      }

      const { data: milestone, error: mErr } = await auth.context.supabase
        .from('contract_milestones')
        .select('id, contract_id, client_id, title, amount, currency, status')
        .eq('id', milestoneId)
        .maybeSingle();

      if (mErr || !milestone) {
        sendJson(res, 404, { error: 'Milestone not found or unauthorized.', code: 'NOT_FOUND' });
        return;
      }
      if (milestone.client_id !== auth.context.userId) {
        sendJson(res, 403, { error: 'Only the contract client can fund this milestone.', code: 'FORBIDDEN' });
        return;
      }
      if (milestone.status !== 'planned') {
        sendJson(res, 400, { error: `Milestone is already "${milestone.status}".`, code: 'INVALID_STATE' });
        return;
      }

      try {
        const config = getRazorpayConfig(env);
        const rzp = getRazorpayClient(config);
        const amountSubunits = Math.round(Number(milestone.amount) * 100);
        const order = await rzp.orders.create({
          amount: amountSubunits,
          currency: config.currency,
          receipt: `ms_${milestone.id.slice(0, 24)}`,
          notes: { milestone_id: milestone.id, contract_id: milestone.contract_id },
        });
        sendJson(res, 200, {
          success: true,
          orderId: order.id,
          amount: amountSubunits,
          currency: config.currency,
          keyId: config.keyId,
          milestoneTitle: milestone.title,
          contractId: milestone.contract_id,
        });
      } catch (err: unknown) {
        sendJson(res, 400, {
          error: extractPaymentErrorMessage(err, 'Failed to create Razorpay order.'),
          code: 'GATEWAY_ERROR',
        });
      }
      return;
    }

    // 4. POST /payments/razorpay/verify
    if (method === 'POST' && pathname === '/payments/razorpay/verify') {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse((await readRawBody(req)) || '{}');
      } catch {
        sendJson(res, 400, { error: 'Invalid request payload' });
        return;
      }

      const milestoneId = typeof body.milestoneId === 'string' ? body.milestoneId.trim() : '';
      const orderId = typeof body.razorpayOrderId === 'string' ? body.razorpayOrderId.trim() : '';
      const paymentId = typeof body.razorpayPaymentId === 'string' ? body.razorpayPaymentId.trim() : '';
      const signature = typeof body.razorpaySignature === 'string' ? body.razorpaySignature.trim() : '';

      if (!milestoneId || !orderId || !paymentId || !signature) {
        sendJson(res, 400, {
          error: 'Missing required parameters. Required: milestoneId, razorpayOrderId, razorpayPaymentId, razorpaySignature',
        });
        return;
      }

      const { data: milestone, error: mErr } = await auth.context.supabase
        .from('contract_milestones')
        .select('id, client_id')
        .eq('id', milestoneId)
        .maybeSingle();

      if (mErr || !milestone) {
        sendJson(res, 404, { error: 'Milestone not found.', code: 'NOT_FOUND' });
        return;
      }
      if (milestone.client_id !== auth.context.userId) {
        sendJson(res, 403, { error: 'Only the contract client can verify payment.', code: 'FORBIDDEN' });
        return;
      }

      if (!verifyRazorpayPaymentSignature(orderId, paymentId, signature)) {
        sendJson(res, 422, { error: 'Invalid Razorpay payment signature.', code: 'INVALID_SIGNATURE' });
        return;
      }

      const admin = getAdmin();
      const { data, error: fundErr } = await admin.rpc('fund_milestone', {
        p_milestone_id: milestoneId,
      });
      if (fundErr) {
        sendJson(res, 400, { error: fundErr.message, code: fundErr.code });
        return;
      }
      sendJson(res, 200, { success: true, milestone: data });
      return;
    }

    // 5. POST /milestones/:id/fund
    const fundMatch = pathname.match(/^\/milestones\/([^/]+)\/fund$/);
    if (method === 'POST' && fundMatch) {
      const milestoneId = decodeURIComponent(fundMatch[1]).trim();
      if (!UUID_REGEX.test(milestoneId)) {
        sendJson(res, 400, { error: 'Invalid milestone ID format.', code: 'INVALID_ID' });
        return;
      }

      const isProduction = env.NODE_ENV === 'production';
      const allowSimulated =
        env.ENABLE_SIMULATED_PAYMENTS === 'true' ||
        env.NEXT_PUBLIC_ENABLE_SIMULATED_PAYMENTS === 'true';
      if (isProduction && !allowSimulated) {
        sendJson(res, 400, {
          error: 'Simulated escrow funding is disabled in production. Please use Razorpay to fund milestones.',
          code: 'SIMULATED_PAYMENTS_DISABLED',
        });
        return;
      }

      const { data: milestoneData, error: milestoneError } = await auth.context.supabase
        .from('contract_milestones')
        .select('id, client_id, status, contracts:contract_id (id, client_id, company_id)')
        .eq('id', milestoneId)
        .single();

      if (milestoneError || !milestoneData) {
        sendJson(res, 404, { error: 'Milestone not found.', code: 'NOT_FOUND' });
        return;
      }

      const rawContract = Array.isArray(milestoneData.contracts)
        ? milestoneData.contracts[0]
        : milestoneData.contracts;
      const isDirectClient =
        milestoneData.client_id === auth.context.userId ||
        rawContract?.client_id === auth.context.userId;

      if (!isDirectClient) {
        sendJson(res, 403, { error: 'You are not authorized to fund this milestone.', code: 'FORBIDDEN' });
        return;
      }

      const admin = getAdmin();
      const { data, error } = await admin.rpc('fund_milestone', { p_milestone_id: milestoneId });
      if (error) {
        sendJson(res, 400, { error: error.message, code: error.code });
        return;
      }

      const raw = data as Record<string, unknown>;
      if (typeof raw.freelancer_id === 'string') {
        await sendNotificationBestEffort({
          userId: raw.freelancer_id,
          type: 'milestone_funded',
          title: 'Milestone Funded',
          message: `Milestone "${String(raw.title || '')}" ($${String(raw.amount || '')}) has been funded into escrow. You can begin work.`,
          link: `/contracts/${String(raw.contract_id)}`,
          metadata: { milestoneId: raw.id, contractId: raw.contract_id, amount: raw.amount },
          idempotencyKey: `notif:milestone_funded:${String(raw.id)}`,
        });
      }
      if (typeof raw.contract_id === 'string') {
        await sendSystemMessageBestEffort({
          contractId: raw.contract_id,
          senderId: auth.context.userId,
          content: `📋 Milestone #${String(raw.sequence_order || 1)} Funded ($${Number(raw.amount || 0).toFixed(2)}): "${String(raw.title || '')}" has been funded into escrow. Freelancer may begin work!`,
        });
      }

      sendJson(res, 200, { success: true, milestone: raw });
      return;
    }

    // 6. POST /milestones/:id/approve
    const approveMatch = pathname.match(/^\/milestones\/([^/]+)\/approve$/);
    if (method === 'POST' && approveMatch) {
      const milestoneId = decodeURIComponent(approveMatch[1]).trim();
      if (!UUID_REGEX.test(milestoneId)) {
        sendJson(res, 400, { error: 'Invalid milestone ID format.', code: 'INVALID_ID' });
        return;
      }

      let body: Record<string, unknown> = {};
      try {
        const rawText = await readRawBody(req);
        if (rawText) body = JSON.parse(rawText);
      } catch {
        body = {};
      }

      const { data: msCheck } = await auth.context.supabase
        .from('contract_milestones')
        .select('id, client_id')
        .eq('id', milestoneId)
        .maybeSingle();

      if (!msCheck) {
        sendJson(res, 404, { error: 'Milestone not found.', code: 'NOT_FOUND' });
        return;
      }
      if (msCheck.client_id !== auth.context.userId) {
        sendJson(res, 403, { error: 'Only the client can approve and release milestone funds.', code: 'FORBIDDEN' });
        return;
      }

      const { data, error } = await auth.context.supabase.rpc('approve_and_release_milestone', {
        p_milestone_id: milestoneId,
        p_feedback: typeof body.feedback === 'string' && body.feedback.trim() ? body.feedback.trim() : 'Approved by client',
        p_delivery_id: typeof body.deliveryId === 'string' ? body.deliveryId : null,
      });

      if (error || !data) {
        sendJson(res, error?.code === '42501' ? 403 : 400, {
          error: error?.message || 'Failed to approve milestone.',
          code: error?.code || 'APPROVE_FAILED',
        });
        return;
      }

      const raw = data as Record<string, unknown>;
      try {
        const { payoutEngine } = await import('../../../lib/services/payout-engine.ts');
        await payoutEngine.initiateMilestonePayout(milestoneId);
      } catch (payoutErr: unknown) {
        logStructured('warn', SERVICE_NAME, 'milestone_payout_nonfatal', {
          milestoneId,
          error: payoutErr instanceof Error ? payoutErr.message : String(payoutErr),
        });
      }

      if (typeof raw.freelancer_id === 'string') {
        await sendNotificationBestEffort({
          userId: raw.freelancer_id,
          type: 'milestone_released',
          title: 'Milestone Approved & Released',
          message: `Milestone "${String(raw.title || '')}" has been approved and funds released.`,
          link: `/contracts/${String(raw.contract_id)}`,
          metadata: { milestoneId: raw.id, contractId: raw.contract_id },
          idempotencyKey: `notif:milestone_released:${String(raw.id)}`,
        });
      }

      sendJson(res, 200, { success: true, milestone: raw });
      return;
    }

    // 7. GET /contracts/:id/ledger
    const ledgerMatch = pathname.match(/^\/contracts\/([^/]+)\/ledger$/);
    if (method === 'GET' && ledgerMatch) {
      const contractId = decodeURIComponent(ledgerMatch[1]).trim();
      if (!UUID_REGEX.test(contractId)) {
        sendJson(res, 400, { error: 'Invalid contract ID format.', code: 'INVALID_ID' });
        return;
      }

      const { data: contractAccess } = await auth.context.supabase
        .from('contracts')
        .select('id')
        .eq('id', contractId)
        .maybeSingle();

      if (!contractAccess) {
        sendJson(res, 403, { error: 'Contract not found or inaccessible.', code: 'FORBIDDEN' });
        return;
      }

      const admin = getAdmin();
      const { data: entries, error: lErr } = await admin
        .from('payment_ledger')
        .select('*')
        .eq('contract_id', contractId)
        .order('created_at', { ascending: false });

      if (lErr) {
        sendJson(res, 400, { error: lErr.message, code: lErr.code });
        return;
      }

      sendJson(res, 200, { success: true, entries: entries || [] });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  };
}
