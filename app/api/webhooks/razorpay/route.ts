import { NextRequest, NextResponse } from 'next/server';
import { forwardWebhookToBillingService } from '@/lib/billing/proxy-helper';
import { processRazorpayWebhook } from '@/lib/payments/webhook-handlers';

/**
 * Hardened Razorpay Webhook Endpoint for asynchronous payment events.
 *
 * Security & Reliability Guarantees:
 * 1. Cryptographic HMAC SHA-256 signature verification in constant time against raw request body before database interactions.
 * 2. Dedicated server-only Supabase admin client (SERVICE_ROLE_KEY) - never exposed to clients.
 * 3. Webhook event deduplication tracking via public.webhook_events table.
 * 4. Fail-closed validation: Order attempt must exist, amount and currency must match.
 * 5. Atomic database-level idempotency via PostgreSQL procedure reconcile_webhook_payment / reconcile_timesheet_webhook_payment.
 * 6. Clean separation of 400 (tampering / bad input) vs 500 (transient DB failures for gateway retry).
 */
export async function POST(request: NextRequest) {
  try {
    const signature = request.headers.get('x-razorpay-signature');
    const rawBody = await request.text();

    if (signature) {
      const proxied = await forwardWebhookToBillingService(
        '/webhooks/razorpay',
        rawBody,
        'x-razorpay-signature',
        signature
      );
      if (proxied) return proxied;
    }

    const result = await processRazorpayWebhook(rawBody, signature);
    return NextResponse.json(result.body, { status: result.status });
  } catch (err: unknown) {
    console.error('[Razorpay Webhook] Fatal processing error:', err);
    return NextResponse.json(
      { error: 'Internal server error processing webhook' },
      { status: 500 }
    );
  }
}
