import { NextRequest, NextResponse } from 'next/server';
import { forwardWebhookToBillingService } from '@/lib/billing/proxy-helper';
import { processStripeWebhook } from '@/lib/payments/webhook-handlers';

export async function POST(request: NextRequest) {
  const signature = request.headers.get('stripe-signature');
  const rawBody = await request.text();

  if (signature) {
    const proxied = await forwardWebhookToBillingService(
      '/webhooks/stripe',
      rawBody,
      'stripe-signature',
      signature
    );
    if (proxied) return proxied;
  }

  const result = await processStripeWebhook(rawBody, signature);
  return NextResponse.json(result.body, { status: result.status });
}
