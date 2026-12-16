import { NextResponse } from 'next/server';
import { getValidatedAccessToken } from '@/lib/supabase/server';
import { ServiceHttpClient } from '@/packages/service-client/src/index';

export async function forwardToBillingService(
  path: string,
  options: { method?: 'GET' | 'POST'; body?: unknown; timeoutMs?: number } = {}
): Promise<NextResponse | null> {
  const baseUrl = process.env.BILLING_SERVICE_URL?.trim();
  if (!baseUrl) return null;

  const token = await getValidatedAccessToken();
  if (!token) {
    return NextResponse.json(
      { error: 'Authentication required.', code: 'UNAUTHENTICATED' },
      { status: 401 }
    );
  }

  const method = options.method || 'GET';
  const client = new ServiceHttpClient({
    baseUrl,
    timeoutMs: options.timeoutMs ?? (method === 'GET' ? 3000 : 8000),
    serviceName: 'workspace-web',
  });

  const remote = await client.requestJsonSafe<Record<string, unknown>>(path, {
    method,
    body: options.body,
    bearerToken: token,
  });

  if (remote.timedOut && method !== 'GET') {
    return NextResponse.json(
      { error: 'Billing service timed out; please refresh before retrying.' },
      { status: 504 }
    );
  }

  if (remote.degraded && remote.status >= 500) {
    return null;
  }

  return NextResponse.json(remote.ok ? remote.data : { error: remote.error }, {
    status: remote.status,
  });
}

export async function forwardWebhookToBillingService(
  path: string,
  rawBody: string,
  signatureHeaderName: string,
  signatureValue: string | null
): Promise<NextResponse | null> {
  const baseUrl = process.env.BILLING_SERVICE_URL?.trim();
  if (!baseUrl) return null;

  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (signatureValue) {
    headers[signatureHeaderName] = signatureValue;
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: rawBody,
      signal: AbortSignal.timeout(8000),
    });
    const text = await res.text();
    let parsed: unknown = { received: res.ok };
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
    }
    return NextResponse.json(parsed, { status: res.status });
  } catch (err: unknown) {
    const timedOut =
      err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    if (timedOut) {
      return NextResponse.json(
        { error: 'Billing webhook timed out.' },
        { status: 504 }
      );
    }
    return null;
  }
}
