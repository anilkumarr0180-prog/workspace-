import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type Stripe from 'stripe';
import { getAdminSupabaseClient } from '@/lib/supabase/admin';
import { getStripeClient, getStripeWebhookSecret } from '@/lib/stripe';
import {
  getRazorpayConfig,
  isRazorpayWebhookConfigured,
  verifyRazorpayWebhookSignature,
} from '@/lib/razorpay';
import {
  calculateTimesheetPaidAmount,
  validateStripeTimesheetCapture,
} from '@/lib/payments/timesheet-accounting';

export interface WebhookHandlerResult {
  status: number;
  body: Record<string, unknown>;
}

export interface StripeWebhookDeps {
  env?: Record<string, string | undefined>;
  getAdminClient?: () => SupabaseClient;
  constructEvent?: (rawBody: string, signature: string, secret: string) => Stripe.Event;
  initiateTimesheetPayout?: (timesheetId: string) => Promise<unknown>;
}

export interface RazorpayWebhookDeps {
  env?: Record<string, string | undefined>;
  getAdminClient?: () => SupabaseClient;
  isConfigured?: () => boolean;
  verifySignature?: (rawBody: string, signature: string) => boolean;
  initiateTimesheetPayout?: (timesheetId: string) => Promise<unknown>;
}

export async function processStripeWebhook(
  rawBody: string,
  signature: string | null | undefined,
  deps: StripeWebhookDeps = {}
): Promise<WebhookHandlerResult> {
  const env = deps.env || process.env;
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET || getStripeWebhookSecret();

  if (!webhookSecret) {
    return { status: 500, body: { error: 'Stripe webhook secret is not configured.' } };
  }
  if (!signature) {
    return { status: 400, body: { error: 'Missing stripe-signature header.' } };
  }

  let event: Stripe.Event;
  try {
    event = deps.constructEvent
      ? deps.constructEvent(rawBody, signature, webhookSecret)
      : getStripeClient().webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Invalid signature';
    return { status: 400, body: { error: `Webhook signature verification failed: ${message}` } };
  }

  const adminSupabase = deps.getAdminClient ? deps.getAdminClient() : getAdminSupabaseClient();

  const { data: existingEvent } = await adminSupabase
    .from('webhook_events')
    .select('id, status')
    .eq('event_id', event.id)
    .maybeSingle();

  if (existingEvent?.status === 'processed') {
    return { status: 200, body: { received: true, idempotent: true } };
  }

  if (!existingEvent) {
    try {
      await adminSupabase.from('webhook_events').insert({
        event_id: event.id,
        event_type: event.type,
        provider: 'stripe',
        environment: event.livemode ? 'live' : 'test',
        payload_hash: event.id,
        status: 'received',
        metadata: {
          created: event.created,
          api_version: event.api_version,
        },
      });
    } catch {
      // Non-blocking receipt log
    }
  }

  if (event.type === 'payment_intent.succeeded') {
    const paymentIntent = event.data?.object as Stripe.PaymentIntent | undefined;
    const milestoneId = paymentIntent?.metadata?.milestone_id;
    const timesheetId = paymentIntent?.metadata?.timesheet_id;

    if (paymentIntent && milestoneId) {
      try {
        const paymentMetadata = {
          provider: 'stripe',
          environment: paymentIntent.livemode ? 'live' : 'test',
          razorpay_order_id: paymentIntent.id,
          razorpay_payment_id:
            typeof paymentIntent.latest_charge === 'string'
              ? paymentIntent.latest_charge
              : paymentIntent.id,
          captured_amount: paymentIntent.amount,
          captured_currency: paymentIntent.currency.toUpperCase(),
          verified_at: new Date().toISOString(),
          client_id: paymentIntent.metadata?.client_id,
          funded_by: paymentIntent.metadata?.client_id,
          source: 'stripe_webhook',
        };

        const { error: rpcErr } = await adminSupabase.rpc('fund_milestone_with_payment', {
          p_milestone_id: milestoneId,
          p_payment_metadata: paymentMetadata,
        });

        if (rpcErr) {
          const { error: fallbackErr } = await adminSupabase
            .from('contract_milestones')
            .update({
              status: 'funded',
              updated_at: new Date().toISOString(),
            })
            .eq('id', milestoneId)
            .eq('status', 'planned');

          if (fallbackErr) {
            return {
              status: 500,
              body: { error: 'Internal error processing payment reconciliation.' },
            };
          }
        }

        await adminSupabase
          .from('webhook_events')
          .update({
            status: 'processed',
            processed_at: new Date().toISOString(),
            metadata: {
              reconciled_at: new Date().toISOString(),
              milestone_id: milestoneId,
              payment_intent_id: paymentIntent.id,
            },
          })
          .eq('event_id', event.id);
      } catch {
        return {
          status: 500,
          body: { error: 'Internal error processing payment reconciliation.' },
        };
      }
    } else if (paymentIntent && timesheetId) {
      try {
        const { data: timesheet, error: tsError } = await adminSupabase
          .from('timesheets')
          .select('id, contract_id, client_id, freelancer_id, total_amount, status, week_start_date')
          .eq('id', timesheetId)
          .maybeSingle();

        if (tsError || !timesheet) {
          return {
            status: 400,
            body: { error: 'Timesheet not found for webhook reconciliation.' },
          };
        }

        const [{ data: priorSettled }, { data: priorAttempts }] = await Promise.all([
          adminSupabase
            .from('payment_ledger')
            .select('id, contract_id, amount, currency, event_type, status, description, metadata, created_at')
            .eq('contract_id', timesheet.contract_id)
            .in('status', ['succeeded', 'captured', 'completed']),
          adminSupabase
            .from('payment_attempts')
            .select('id, contract_id, billing_type, amount, currency, status, metadata, created_at')
            .eq('contract_id', timesheet.contract_id)
            .in('status', ['captured', 'succeeded']),
        ]);

        const alreadyRecordedIntent = (priorSettled || []).some((r) => {
          const meta = (r.metadata && typeof r.metadata === 'object' ? r.metadata : {}) as Record<
            string,
            unknown
          >;
          return meta.stripe_payment_intent_id === paymentIntent.id;
        });

        if (timesheet.status === 'paid' || alreadyRecordedIntent) {
          await adminSupabase
            .from('webhook_events')
            .update({
              status: 'processed',
              processed_at: new Date().toISOString(),
              metadata: {
                reconciled_at: new Date().toISOString(),
                timesheet_id: timesheetId,
                payment_intent_id: paymentIntent.id,
                idempotent: true,
              },
            })
            .eq('event_id', event.id);

          return { status: 200, body: { received: true, idempotent: true } };
        }

        const priorPaidTotal = calculateTimesheetPaidAmount({
          timesheetId: timesheet.id,
          weekStartDate: timesheet.week_start_date,
          ledgerRows: priorSettled || [],
          attemptRows: priorAttempts || [],
        });
        const totalTimesheetAmount = Number(timesheet.total_amount);
        const expectedBalanceDue = Math.max(
          0,
          Math.round((totalTimesheetAmount - priorPaidTotal) * 100) / 100
        );
        const capturedCents = paymentIntent.amount_received || paymentIntent.amount;

        const captureValidation = validateStripeTimesheetCapture({
          capturedCents,
          capturedCurrency: paymentIntent.currency,
          expectedBalanceDue,
          expectedCurrency: 'USD',
        });

        if (!captureValidation.valid) {
          await adminSupabase
            .from('webhook_events')
            .update({
              status: 'failed',
              error_details: {
                code: captureValidation.code,
                message: captureValidation.error,
              },
            })
            .eq('event_id', event.id);

          return {
            status: 400,
            body: { error: captureValidation.error, code: captureValidation.code },
          };
        }

        const capturedDollars = capturedCents / 100;
        const totalPaidAfterThis = Math.round((priorPaidTotal + capturedDollars) * 100) / 100;
        const isFullySettled = totalPaidAfterThis >= totalTimesheetAmount - 0.01;
        const nextStatus = isFullySettled ? 'paid' : 'approved';

        await adminSupabase
          .from('payment_attempts')
          .update({
            status: 'captured',
            provider: 'stripe',
            updated_at: new Date().toISOString(),
          })
          .eq('razorpay_order_id', paymentIntent.id);

        const { error: tsUpdateErr } = await adminSupabase
          .from('timesheets')
          .update({
            status: nextStatus,
            updated_at: new Date().toISOString(),
          })
          .eq('id', timesheetId);

        if (tsUpdateErr) {
          return {
            status: 500,
            body: { error: 'Failed to update timesheet status during settlement.' },
          };
        }

        const ledgerPayload = {
          contract_id: timesheet.contract_id,
          from_user_id: timesheet.client_id,
          to_user_id: timesheet.freelancer_id,
          amount: capturedDollars,
          currency: 'USD',
          event_type: 'hourly_funded',
          status: 'succeeded',
          description: `Hourly Invoice Payment for Week of ${timesheet.week_start_date} (Stripe Webhook)`,
          metadata: {
            provider: 'stripe',
            source: 'stripe_webhook',
            environment: paymentIntent.livemode ? 'live' : 'test',
            stripe_payment_intent_id: paymentIntent.id,
            timesheet_id: timesheet.id,
            captured_amount: capturedCents,
            captured_currency: paymentIntent.currency.toUpperCase(),
            payment_verified_at: new Date().toISOString(),
            prior_paid_total: priorPaidTotal,
            new_paid_total: totalPaidAfterThis,
            is_fully_settled: isFullySettled,
          },
        };

        const { error: ledgerErr } = await adminSupabase
          .from('payment_ledger')
          .insert(ledgerPayload);
        if (ledgerErr) {
          const { error: fallbackLedgerErr } = await adminSupabase.from('payment_ledger').insert({
            ...ledgerPayload,
            event_type: 'escrow_funded',
            to_user_id: null,
          });
          if (fallbackLedgerErr) {
            return {
              status: 500,
              body: { error: 'Failed to record payment ledger entry.' },
            };
          }
        }

        await adminSupabase
          .from('webhook_events')
          .update({
            status: 'processed',
            processed_at: new Date().toISOString(),
            metadata: {
              reconciled_at: new Date().toISOString(),
              timesheet_id: timesheetId,
              payment_intent_id: paymentIntent.id,
              captured_dollars: capturedDollars,
            },
          })
          .eq('event_id', event.id);

        if (isFullySettled) {
          const triggerPayout =
            deps.initiateTimesheetPayout ??
            (async (id: string) => {
              const { payoutEngine } = await import('@/lib/services/payout-engine');
              return payoutEngine.initiateTimesheetPayout(id);
            });
          void triggerPayout(timesheetId).catch(() => undefined);
        }
      } catch {
        return {
          status: 500,
          body: { error: 'Internal error processing timesheet payment reconciliation.' },
        };
      }
    }
  }

  return { status: 200, body: { received: true } };
}

export async function processRazorpayWebhook(
  rawBody: string,
  signature: string | null | undefined,
  deps: RazorpayWebhookDeps = {}
): Promise<WebhookHandlerResult> {
  const env = deps.env || process.env;
  const configured = deps.isConfigured ? deps.isConfigured() : isRazorpayWebhookConfigured();

  if (!configured) {
    return {
      status: 500,
      body: { error: 'Razorpay webhook secret is not configured on the server.' },
    };
  }
  if (!signature) {
    return { status: 400, body: { error: 'Missing x-razorpay-signature header' } };
  }

  const isValid = deps.verifySignature
    ? deps.verifySignature(rawBody, signature)
    : verifyRazorpayWebhookSignature(rawBody, signature);
  if (!isValid) {
    return { status: 400, body: { error: 'Invalid webhook signature' } };
  }

  const payloadHash = crypto.createHash('sha256').update(rawBody).digest('hex');
  const config = (() => {
    try {
      return getRazorpayConfig(env);
    } catch {
      return { environment: (env.NODE_ENV === 'production' ? 'live' : 'test') as 'live' | 'test' };
    }
  })();

  let eventData: {
    id?: string;
    event?: string;
    payload?: {
      payment?: {
        entity?: {
          id?: string;
          order_id?: string;
          amount?: number | string;
          currency?: string;
          status?: string;
          notes?: Record<string, string>;
        };
      };
      order?: {
        entity?: {
          id?: string;
          amount?: number | string;
          currency?: string;
          status?: string;
          notes?: Record<string, string>;
        };
      };
    };
  };

  try {
    eventData = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { error: 'Malformed JSON payload' } };
  }

  const event = eventData.event || 'unknown';
  const eventId =
    eventData.id && typeof eventData.id === 'string' && eventData.id.trim()
      ? eventData.id.trim()
      : `evt_sha_${payloadHash.slice(0, 24)}`;

  const adminSupabase = deps.getAdminClient ? deps.getAdminClient() : getAdminSupabaseClient();
  const paymentEntity = eventData.payload?.payment?.entity;
  const orderEntity = eventData.payload?.order?.entity;

  if (event !== 'order.paid' && event !== 'payment.captured') {
    await adminSupabase
      .rpc('record_webhook_event_receipt', {
        p_event_id: eventId,
        p_event_type: event,
        p_payload_hash: payloadHash,
        p_environment: config.environment,
        p_status: 'ignored',
        p_metadata: { reason: `Unhandled event type: ${event}` },
      })
      .then(() => undefined, () => undefined);

    return {
      status: 200,
      body: {
        received: true,
        ignored: true,
        event_id: eventId,
        reason: `Unhandled event type: ${event}`,
      },
    };
  }

  const rawMilestoneId = paymentEntity?.notes?.milestone_id || orderEntity?.notes?.milestone_id;
  const rawTimesheetId = paymentEntity?.notes?.timesheet_id || orderEntity?.notes?.timesheet_id;
  const milestoneId =
    typeof rawMilestoneId === 'string' && rawMilestoneId.trim() ? rawMilestoneId.trim() : null;
  const timesheetId =
    typeof rawTimesheetId === 'string' && rawTimesheetId.trim() ? rawTimesheetId.trim() : null;

  if (milestoneId && timesheetId) {
    await adminSupabase
      .rpc('record_webhook_event_receipt', {
        p_event_id: eventId,
        p_event_type: event,
        p_payload_hash: payloadHash,
        p_environment: config.environment,
        p_status: 'failed',
        p_error_details: {
          code: 'CONFLICTING_PAYMENT_METADATA',
          message: 'Both milestone_id and timesheet_id present in payment notes',
        },
      })
      .then(() => undefined, () => undefined);

    return {
      status: 400,
      body: {
        error: 'Conflicting payment metadata: both milestone_id and timesheet_id present',
        code: 'CONFLICTING_PAYMENT_METADATA',
      },
    };
  }

  if (!milestoneId && !timesheetId) {
    await adminSupabase
      .rpc('record_webhook_event_receipt', {
        p_event_id: eventId,
        p_event_type: event,
        p_payload_hash: payloadHash,
        p_environment: config.environment,
        p_status: 'failed',
        p_error_details: {
          code: 'MISSING_PAYMENT_TARGET',
          message: 'Missing both milestone_id and timesheet_id in payment notes',
        },
      })
      .then(() => undefined, () => undefined);

    return {
      status: 400,
      body: {
        error: 'Missing payment target (milestone_id or timesheet_id) in payment notes',
        code: 'MISSING_PAYMENT_TARGET',
      },
    };
  }

  let orderId: string | undefined;
  let paymentId: string | null = null;
  let amountSubunits: number | null = null;
  let currency: string | null = null;

  if (event === 'payment.captured') {
    if (paymentEntity?.status && paymentEntity.status !== 'captured') {
      await adminSupabase
        .rpc('record_webhook_event_receipt', {
          p_event_id: eventId,
          p_event_type: event,
          p_payload_hash: payloadHash,
          p_environment: config.environment,
          p_status: 'ignored',
          p_metadata: { reason: `Payment status is '${paymentEntity.status}', not 'captured'.` },
        })
        .then(() => undefined, () => undefined);

      return {
        status: 200,
        body: {
          received: true,
          ignored: true,
          event_id: eventId,
          reason: `Payment status is '${paymentEntity.status}', not 'captured'.`,
        },
      };
    }
    orderId = paymentEntity?.order_id || orderEntity?.id;
    paymentId = paymentEntity?.id || null;
    amountSubunits = paymentEntity?.amount != null ? Number(paymentEntity.amount) : null;
    currency = paymentEntity?.currency || null;
  } else if (event === 'order.paid') {
    if (orderEntity?.status && orderEntity.status !== 'paid') {
      await adminSupabase
        .rpc('record_webhook_event_receipt', {
          p_event_id: eventId,
          p_event_type: event,
          p_payload_hash: payloadHash,
          p_environment: config.environment,
          p_status: 'ignored',
          p_metadata: { reason: `Order status is '${orderEntity.status}', not 'paid'.` },
        })
        .then(() => undefined, () => undefined);

      return {
        status: 200,
        body: {
          received: true,
          ignored: true,
          event_id: eventId,
          reason: `Order status is '${orderEntity.status}', not 'paid'.`,
        },
      };
    }
    orderId = orderEntity?.id || paymentEntity?.order_id;
    paymentId = paymentEntity?.id || null;
    amountSubunits = orderEntity?.amount != null ? Number(orderEntity.amount) : null;
    currency = orderEntity?.currency || null;
  }

  if (!orderId || typeof orderId !== 'string' || !orderId.trim()) {
    await adminSupabase
      .rpc('record_webhook_event_receipt', {
        p_event_id: eventId,
        p_event_type: event,
        p_payload_hash: payloadHash,
        p_environment: config.environment,
        p_status: 'failed',
        p_error_details: {
          code: 'MISSING_ORDER_ID',
          message: 'Missing Razorpay order_id in webhook payload',
        },
      })
      .then(() => undefined, () => undefined);

    return {
      status: 400,
      body: { error: 'Missing Razorpay order_id in webhook payload', code: 'MISSING_ORDER_ID' },
    };
  }

  let result: unknown;
  let rpcError: { code?: string; message: string } | null = null;

  if (milestoneId) {
    const res = await adminSupabase.rpc('reconcile_webhook_payment', {
      p_milestone_id: milestoneId,
      p_razorpay_order_id: orderId.trim(),
      p_razorpay_payment_id: paymentId ? paymentId.trim() : null,
      p_amount_subunits: amountSubunits != null && !isNaN(amountSubunits) ? amountSubunits : null,
      p_currency: currency ? currency.trim() : null,
      p_payment_metadata: {
        provider: 'razorpay',
        source: 'webhook',
        target_type: 'milestone',
        event,
        environment: config.environment,
        razorpay_order_id: orderId.trim(),
        razorpay_payment_id: paymentId ? paymentId.trim() : null,
        processed_at: new Date().toISOString(),
      },
      p_event_id: eventId,
      p_payload_hash: payloadHash,
    });
    result = res.data;
    rpcError = res.error;
  } else if (timesheetId) {
    const res = await adminSupabase.rpc('reconcile_timesheet_webhook_payment', {
      p_timesheet_id: timesheetId,
      p_razorpay_order_id: orderId.trim(),
      p_razorpay_payment_id: paymentId ? paymentId.trim() : null,
      p_amount_subunits: amountSubunits != null && !isNaN(amountSubunits) ? amountSubunits : null,
      p_currency: currency ? currency.trim() : null,
      p_payment_metadata: {
        provider: 'razorpay',
        source: 'webhook',
        target_type: 'timesheet',
        event,
        environment: config.environment,
        razorpay_order_id: orderId.trim(),
        razorpay_payment_id: paymentId ? paymentId.trim() : null,
        processed_at: new Date().toISOString(),
      },
      p_event_id: eventId,
      p_payload_hash: payloadHash,
    });
    result = res.data;
    rpcError = res.error;

    const tsWebhookResult = res.data as { status?: string } | null;
    if (!res.error && timesheetId && tsWebhookResult?.status === 'paid') {
      const triggerPayout =
        deps.initiateTimesheetPayout ??
        (async (id: string) => {
          const { payoutEngine } = await import('@/lib/services/payout-engine');
          return payoutEngine.initiateTimesheetPayout(id);
        });
      void triggerPayout(timesheetId).catch(() => undefined);
    }
  }

  if (rpcError) {
    await adminSupabase
      .rpc('record_webhook_event_receipt', {
        p_event_id: eventId,
        p_event_type: event,
        p_payload_hash: payloadHash,
        p_environment: config.environment,
        p_status: 'failed',
        p_error_details: { code: rpcError.code, message: rpcError.message },
      })
      .then(() => undefined, () => undefined);

    if (rpcError.code === '23503' || rpcError.code === '22023') {
      return { status: 400, body: { error: rpcError.message, code: rpcError.code } };
    }
    return {
      status: 500,
      body: { error: `Database error during webhook reconciliation: ${rpcError.message}` },
    };
  }

  const res = result as { success?: boolean; idempotent?: boolean; status?: string } | null;
  return {
    status: 200,
    body: {
      received: true,
      event,
      event_id: eventId,
      idempotent: Boolean(res?.idempotent),
      status: res?.status || (timesheetId ? 'paid' : 'funded'),
    },
  };
}
