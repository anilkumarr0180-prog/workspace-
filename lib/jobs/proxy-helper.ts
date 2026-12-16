import { NextResponse } from 'next/server';
import { getValidatedAccessToken } from '@/lib/supabase/server';
import { ServiceHttpClient } from '@/packages/service-client/src/index';

export interface JobsForwardOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  requireAuth?: boolean;
  optionalAuth?: boolean;
  timeoutMs?: number;
  cacheControl?: string;
}

/**
 * Forwards a request to JOBS_SERVICE_URL when configured.
 * Returns null when JOBS_SERVICE_URL is unset or on immediate connection failure
 * so the caller can execute the original in-process implementation.
 * Never falls back after an ambiguous non-GET timeout (returns 504 instead).
 */
export async function forwardToJobsService(
  path: string,
  options: JobsForwardOptions = {}
): Promise<NextResponse | null> {
  const baseUrl = process.env.JOBS_SERVICE_URL?.trim();
  if (!baseUrl) return null;

  let token: string | undefined;
  if (options.requireAuth || options.optionalAuth) {
    try {
      token = (await getValidatedAccessToken()) || undefined;
    } catch {
      token = undefined;
    }

    if (options.requireAuth && !token) {
      return NextResponse.json(
        { error: 'Authentication required.', code: 'UNAUTHENTICATED' },
        { status: 401 }
      );
    }
  }

  const method = options.method || 'GET';
  const client = new ServiceHttpClient({
    baseUrl,
    timeoutMs: options.timeoutMs ?? (method === 'GET' ? 3000 : 5000),
    serviceName: 'workspace-web',
  });

  const remote = await client.requestJsonSafe<Record<string, unknown>>(path, {
    method,
    body: options.body,
    bearerToken: token,
  });

  if (remote.timedOut && method !== 'GET') {
    return NextResponse.json(
      { error: 'Jobs service timed out; please refresh before retrying.' },
      { status: 504 }
    );
  }

  if (remote.degraded && remote.status >= 500) {
    return null;
  }

  const headers: Record<string, string> = {};
  if (remote.ok && options.cacheControl) {
    headers['Cache-Control'] = options.cacheControl;
  }

  return NextResponse.json(
    remote.ok ? remote.data : { error: remote.error },
    {
      status: remote.status,
      headers,
    }
  );
}
