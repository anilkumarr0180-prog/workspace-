import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createBillingHandler } from '../../services/billing-service/src/server.ts';

const VALID_CONTRACT_ID = '11111111-1111-4111-8111-111111111111';
const VALID_MILESTONE_ID = '22222222-2222-4222-8222-222222222222';
const VALID_CLIENT_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_USER_ID = '99999999-9999-4999-8999-999999999999';

test('billing-service enforces auth, RLS, webhook signatures, and webhook idempotency', async () => {
  const processedEvents = new Set<string>();
  let currentActorId = VALID_CLIENT_ID;

  const mockDb = {
    from(table: string) {
      if (table === 'webhook_events') {
        return {
          select() {
            return {
              limit() {
                return Promise.resolve({ data: [{ id: 'w-1' }], error: null });
              },
              eq(_col: string, val: string) {
                return {
                  maybeSingle() {
                    return Promise.resolve({
                      data: processedEvents.has(val) ? { id: 'w-1', status: 'processed' } : null,
                      error: null,
                    });
                  },
                };
              },
            };
          },
          insert(row: { event_id: string }) {
            processedEvents.add(row.event_id);
            return Promise.resolve({ error: null });
          },
          update() {
            return {
              eq() {
                return Promise.resolve({ error: null });
              },
            };
          },
        };
      }
      if (table === 'contract_milestones') {
        return {
          select() {
            return {
              eq() {
                return {
                  single() {
                    return Promise.resolve({
                      data: { id: VALID_MILESTONE_ID, client_id: VALID_CLIENT_ID, status: 'planned' },
                      error: null,
                    });
                  },
                  maybeSingle() {
                    return Promise.resolve({
                      data: { id: VALID_MILESTONE_ID, client_id: VALID_CLIENT_ID, status: 'planned' },
                      error: null,
                    });
                  },
                };
              },
            };
          },
        };
      }
      return {
        select() {
          return {
            eq() {
              return {
                maybeSingle() {
                  return Promise.resolve({ data: null, error: null });
                },
                order() {
                  return Promise.resolve({ data: [], error: null });
                },
              };
            },
          };
        },
      };
    },
  };

  const handler = createBillingHandler({
    env: {
      STRIPE_WEBHOOK_SECRET: 'whsec_test_secret',
      NODE_ENV: 'test',
    },
    getAdminClient: () => mockDb as never,
    verifyBearer: async (authHeader) => {
      if (!authHeader) return { ok: false, status: 401, error: 'Missing Bearer token' };
      return {
        ok: true,
        context: {
          userId: currentActorId,
          email: 'actor@test.local',
          accessToken: 'tok',
          supabase: mockDb as never,
        },
      };
    },
    constructStripeEvent: (_raw, sig) => {
      if (sig !== 'valid_sig') throw new Error('Bad signature');
      return {
        id: 'evt_test_1',
        type: 'payment_intent.succeeded',
        livemode: false,
        created: 1700000000,
        api_version: '2024-06-20',
      } as never;
    },
    isRazorpayWebhookConfigured: () => true,
    verifyRazorpayWebhook: (_raw, sig) => sig === 'valid_rzp_sig',
  });

  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    assert.equal((await fetch(`${baseUrl}/health`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/ready`)).status, 200);

    // Unauthenticated user-initiated calls -> 401
    assert.equal((await fetch(`${baseUrl}/milestones/${VALID_MILESTONE_ID}/fund`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${baseUrl}/milestones/${VALID_MILESTONE_ID}/approve`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${baseUrl}/contracts/${VALID_CONTRACT_ID}/ledger`)).status, 401);

    // Invalid Stripe & Razorpay webhook signatures -> 400
    const badStripe = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: { 'stripe-signature': 'invalid_sig' },
      body: '{}',
    });
    assert.equal(badStripe.status, 400);

    const badRzp = await fetch(`${baseUrl}/webhooks/razorpay`, {
      method: 'POST',
      headers: { 'x-razorpay-signature': 'invalid_rzp_sig' },
      body: '{}',
    });
    assert.equal(badRzp.status, 400);

    // Duplicate Stripe webhook delivery -> idempotent: true on second delivery
    const firstStripe = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: { 'stripe-signature': 'valid_sig' },
      body: '{}',
    });
    assert.equal(firstStripe.status, 200);

    const dupStripe = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: { 'stripe-signature': 'valid_sig' },
      body: '{}',
    });
    assert.equal(dupStripe.status, 200);
    const dupBody = (await dupStripe.json()) as { idempotent?: boolean };
    assert.equal(dupBody.idempotent, true);

    // Non-client funding / approval -> 403 Forbidden
    currentActorId = OTHER_USER_ID;
    const authHeaders = { Authorization: 'Bearer valid', 'Content-Type': 'application/json' };
    const forbiddenFund = await fetch(`${baseUrl}/milestones/${VALID_MILESTONE_ID}/fund`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(forbiddenFund.status, 403);

    const forbiddenApprove = await fetch(`${baseUrl}/milestones/${VALID_MILESTONE_ID}/approve`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(forbiddenApprove.status, 403);

    // Razorpay verify missing fields -> 400
    const badVerify = await fetch(`${baseUrl}/payments/razorpay/verify`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ milestoneId: VALID_MILESTONE_ID }),
    });
    assert.equal(badVerify.status, 400);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});


test('Stage 4.1: Stripe hourly timesheet settlement, mismatch failure, and duplicate safety', async () => {
  const timesheetId = '55555555-5555-4555-8555-555555555555';
  const contractId = '66666666-6666-4666-8666-666666666666';
  const attemptId = '77777777-7777-4777-8777-777777777777';

  let webhookStatus = 'received';
  let timesheetStatus = 'approved';
  let ledgerInserts = 0;
  const payoutCalls: string[] = [];
  const amountToReturn = 50000; // $500.00 in cents (subtotal 500 -> paidAmount 500)

  const mockAdmin = {
    from: (table: string) => {
      if (table === 'webhook_events') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: webhookStatus === 'none' ? null : { id: 'wh_1', status: webhookStatus },
                error: null,
              }),
            }),
          }),
          insert: () => Promise.resolve({ error: null }),
          update: (vals: { status?: string }) => ({
            eq: async () => {
              if (vals.status) webhookStatus = vals.status;
              return { error: null };
            },
          }),
        };
      }
      if (table === 'payment_attempts') {
        return {
          select: () => ({
            eq: () => ({
              in: async () => ({ data: [], error: null }),
              order: () => ({
                limit: () => ({
                  maybeSingle: async () => ({
                    data: {
                      id: attemptId,
                      amount: 500,
                      currency: 'USD',
                      client_id: VALID_CLIENT_ID,
                      status: 'created',
                      metadata: {},
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          }),
          update: () => ({
            eq: async () => ({ error: null }),
          }),
        };
      }
      if (table === 'timesheets') {
        const row = {
          id: timesheetId,
          status: timesheetStatus,
          total_amount: 500,
          contract_id: contractId,
          client_id: VALID_CLIENT_ID,
          freelancer_id: OTHER_USER_ID,
          week_start_date: '2026-12-07',
        };
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({ data: row, error: null }),
              maybeSingle: async () => ({ data: row, error: null }),
            }),
          }),
          update: (vals: { status?: string }) => ({
            eq: async () => {
              if (vals.status) timesheetStatus = vals.status;
              return { error: null };
            },
          }),
        };
      }
      if (table === 'payment_ledger') {
        return {
          select: () => ({
            eq: () => ({
              in: async () => ({ data: [], error: null }),
              eq: () => ({
                limit: async () => ({ data: ledgerInserts > 0 ? [{ id: 'led_1' }] : [], error: null }),
              }),
            }),
          }),
          insert: async () => {
            ledgerInserts += 1;
            return { error: null };
          },
        };
      }
      if (table === 'contracts') {
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({ data: { client_id: VALID_CLIENT_ID, freelancer_id: OTHER_USER_ID }, error: null }),
            }),
          }),
        };
      }
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: null, error: null }),
          }),
        }),
      };
    },
  };

  const handler = createBillingHandler({
    env: { STRIPE_WEBHOOK_SECRET: 'whsec_test' },
    getAdminClient: () => mockAdmin as never,
    constructStripeEvent: (rawBody: string) => {
      const parsed = JSON.parse(rawBody) as { id: string; amount_received: number };
      return {
        id: parsed.id,
        type: 'payment_intent.succeeded',
        livemode: false,
        created: 1700000000,
        api_version: '2025-01-01',
        data: {
          object: {
            id: 'pi_ts_1',
            amount: parsed.amount_received,
            amount_received: parsed.amount_received,
            currency: 'usd',
            metadata: {
              type: 'timesheet_payment',
              timesheet_id: timesheetId,
              contract_id: contractId,
              subtotal: '500',
              clientFee: '0',
            },
          },
        },
      } as never;
    },
    initiateTimesheetPayout: async (tsId: string) => {
      payoutCalls.push(tsId);
    },
  });

  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Amount mismatch -> 400 and webhook_events marked failed (never processed)
    webhookStatus = 'none';
    const mismatchRes = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: { 'stripe-signature': 'sig_ok' },
      body: JSON.stringify({ id: 'evt_ts_mismatch', amount_received: 100 }),
    });
    assert.equal(mismatchRes.status, 400);
    assert.equal(webhookStatus, 'failed');
    assert.equal(timesheetStatus, 'approved');
    assert.equal(ledgerInserts, 0);

    // 2. Valid hourly timesheet settlement -> 200, timesheet paid, ledger inserted, payout triggered, event processed
    webhookStatus = 'none';
    const okRes = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: { 'stripe-signature': 'sig_ok' },
      body: JSON.stringify({ id: 'evt_ts_ok', amount_received: amountToReturn }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(webhookStatus, 'processed');
    assert.equal(timesheetStatus, 'paid');
    assert.equal(ledgerInserts, 1);
    assert.deepEqual(payoutCalls, [timesheetId]);

    // 3. Duplicate delivery -> idempotent: true, zero duplicate ledger or payout
    const dupRes = await fetch(`${baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: { 'stripe-signature': 'sig_ok' },
      body: JSON.stringify({ id: 'evt_ts_ok', amount_received: amountToReturn }),
    });
    assert.equal(dupRes.status, 200);
    const dupJson = (await dupRes.json()) as { idempotent?: boolean };
    assert.equal(dupJson.idempotent, true);
    assert.equal(ledgerInserts, 1);
    assert.deepEqual(payoutCalls, [timesheetId]);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('Stage 4.1: Razorpay payment.captured milestone & timesheet reconciliation, RPC failure, and duplicate safety', async () => {
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const payoutCalls: string[] = [];
  let recordedStatus = 'received';
  let duplicateReceipt = false;
  let forceRpcError = false;

  const mockAdmin = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      if (name === 'record_webhook_event_receipt') {
        if (args.p_status) {
          recordedStatus = String(args.p_status);
        }
        return {
          data: {
            id: 'wh_rzp_1',
            duplicate: duplicateReceipt,
            status: duplicateReceipt ? 'processed' : recordedStatus,
          },
          error: null,
        };
      }
      if (forceRpcError) {
        return { data: null, error: { code: '50000', message: 'db transient error' } };
      }
      if (name === 'reconcile_webhook_payment') {
        recordedStatus = 'processed';
        return { data: { status: 'funded' }, error: null };
      }
      if (name === 'reconcile_timesheet_webhook_payment') {
        recordedStatus = 'processed';
        if (duplicateReceipt) {
          return { data: { idempotent: true, status: 'already_paid' }, error: null };
        }
        return { data: { status: 'paid' }, error: null };
      }
      return { data: null, error: null };
    },
    from: (table: string) => {
      if (table === 'webhook_events') {
        return {
          update: (vals: { status?: string }) => ({
            eq: async () => {
              if (vals.status) recordedStatus = vals.status;
              return { error: null };
            },
          }),
        };
      }
      return {
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
      };
    },
  };

  const handler = createBillingHandler({
    env: { RAZORPAY_KEY_ID: 'rzp_test_1', RAZORPAY_KEY_SECRET: 'secret_1' },
    getAdminClient: () => mockAdmin as never,
    isRazorpayWebhookConfigured: () => true,
    verifyRazorpayWebhook: (_raw, sig) => sig === 'valid_rzp_sig',
    initiateTimesheetPayout: async (tsId: string) => {
      payoutCalls.push(tsId);
    },
  });

  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Conflicting milestone_id + timesheet_id -> 400
    const conflictRes = await fetch(`${baseUrl}/webhooks/razorpay`, {
      method: 'POST',
      headers: { 'x-razorpay-signature': 'valid_rzp_sig' },
      body: JSON.stringify({
        id: 'evt_rzp_conflict',
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: 'pay_1',
              order_id: 'order_1',
              amount: 10000,
              currency: 'INR',
              notes: { milestone_id: VALID_MILESTONE_ID, timesheet_id: '55555555-5555-4555-8555-555555555555' },
            },
          },
        },
      }),
    });
    assert.equal(conflictRes.status, 400);
    assert.equal(recordedStatus, 'failed');

    // 2. Failed RPC execution -> 500 (retryable), never marked processed
    forceRpcError = true;
    recordedStatus = 'received';
    const failRpcRes = await fetch(`${baseUrl}/webhooks/razorpay`, {
      method: 'POST',
      headers: { 'x-razorpay-signature': 'valid_rzp_sig' },
      body: JSON.stringify({
        id: 'evt_rzp_fail',
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: 'pay_fail',
              order_id: 'order_fail',
              amount: 10000,
              currency: 'INR',
              notes: { milestone_id: VALID_MILESTONE_ID },
            },
          },
        },
      }),
    });
    assert.equal(failRpcRes.status, 500);
    assert.equal(recordedStatus, 'failed');

    // 3. Successful milestone payment.captured -> reconcile_webhook_payment called with exact args & processed
    forceRpcError = false;
    recordedStatus = 'received';
    const okMilestoneRes = await fetch(`${baseUrl}/webhooks/razorpay`, {
      method: 'POST',
      headers: { 'x-razorpay-signature': 'valid_rzp_sig' },
      body: JSON.stringify({
        id: 'evt_rzp_ms_ok',
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: 'pay_ms_1',
              order_id: 'order_ms_1',
              amount: 10000,
              currency: 'INR',
              notes: { milestone_id: VALID_MILESTONE_ID },
            },
          },
        },
      }),
    });
    assert.equal(okMilestoneRes.status, 200);
    assert.equal(recordedStatus, 'processed');
    const msRpc = rpcCalls.filter((c) => c.name === 'reconcile_webhook_payment').pop();
    assert.ok(msRpc);
    assert.equal(msRpc.args.p_razorpay_order_id, 'order_ms_1');
    assert.equal(msRpc.args.p_razorpay_payment_id, 'pay_ms_1');

    // 4. Successful timesheet payment.captured -> reconcile_timesheet_webhook_payment + initiateTimesheetPayout
    const tsId = '55555555-5555-4555-8555-555555555555';
    recordedStatus = 'received';
    const okTsRes = await fetch(`${baseUrl}/webhooks/razorpay`, {
      method: 'POST',
      headers: { 'x-razorpay-signature': 'valid_rzp_sig' },
      body: JSON.stringify({
        id: 'evt_rzp_ts_ok',
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: 'pay_ts_1',
              order_id: 'order_ts_1',
              amount: 25000,
              currency: 'INR',
              notes: { timesheet_id: tsId },
            },
          },
        },
      }),
    });
    assert.equal(okTsRes.status, 200);
    assert.equal(recordedStatus, 'processed');
    assert.deepEqual(payoutCalls, [tsId]);

    // 5. Duplicate webhook -> 200 idempotent, no extra RPC or payout
    duplicateReceipt = true;
    const prevRpcCount = rpcCalls.length;
    const dupRes = await fetch(`${baseUrl}/webhooks/razorpay`, {
      method: 'POST',
      headers: { 'x-razorpay-signature': 'valid_rzp_sig' },
      body: JSON.stringify({
        id: 'evt_rzp_ts_ok',
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: 'pay_ts_1',
              order_id: 'order_ts_1',
              amount: 25000,
              currency: 'INR',
              notes: { timesheet_id: tsId },
            },
          },
        },
      }),
    });
    assert.equal(dupRes.status, 200);
    const dupJson = (await dupRes.json()) as { idempotent?: boolean };
    assert.equal(dupJson.idempotent, true);
    assert.deepEqual(payoutCalls, [tsId]);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});
