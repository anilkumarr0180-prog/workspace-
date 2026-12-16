import { NextResponse } from 'next/server';
import { getValidatedAccessToken } from '@/lib/supabase/server';
import { ServiceHttpClient } from '@/packages/service-client/src/index';

export interface ForwardOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  timeoutMs?: number;
}

/**
 * Forwards an authenticated request to CONTRACTS_SERVICE_URL when configured.
 * Returns null when CONTRACTS_SERVICE_URL is unset or on immediate connection failure
 * so the caller can execute the original in-process implementation.
 * Never falls back after an ambiguous POST/PATCH timeout (returns 504 instead).
 */
export async function forwardToContractsService(
  path: string,
  options: ForwardOptions = {}
): Promise<NextResponse | null> {
  const baseUrl = process.env.CONTRACTS_SERVICE_URL?.trim();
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
    timeoutMs: options.timeoutMs ?? (method === 'GET' ? 3000 : 4000),
    serviceName: 'workspace-web',
  });

  const remote = await client.requestJsonSafe<Record<string, unknown>>(path, {
    method,
    body: options.body,
    bearerToken: token,
  });

  if (remote.timedOut && method !== 'GET') {
    return NextResponse.json(
      { error: 'Contracts service timed out; please refresh before retrying.' },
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
