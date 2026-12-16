import { NextResponse } from 'next/server';
import { ServiceHttpClient } from '@/packages/service-client/src/index';

export interface ProfilesForwardOptions {
  method?: 'GET' | 'PATCH';
  body?: unknown;
  bearerToken?: string;
  timeoutMs?: number;
  cacheControl?: string;
}

/**
 * Forwards a request to PROFILES_SERVICE_URL when configured.
 * Returns null when PROFILES_SERVICE_URL is unset or on immediate connection failure
 * so the caller can execute the original in-process implementation.
 */
export async function forwardToProfilesService(
  path: string,
  options: ProfilesForwardOptions = {}
): Promise<NextResponse | null> {
  const baseUrl = process.env.PROFILES_SERVICE_URL?.trim();
  if (!baseUrl) return null;

  const method = options.method || 'GET';
  const client = new ServiceHttpClient({
    baseUrl,
    timeoutMs: options.timeoutMs ?? 3000,
    serviceName: 'workspace-web',
  });

  const remote = await client.requestJsonSafe<Record<string, unknown>>(path, {
    method,
    body: options.body,
    bearerToken: options.bearerToken,
  });

  if (remote.timedOut && method !== 'GET') {
    return NextResponse.json(
      { error: 'Profiles service timed out; please refresh before retrying.' },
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

  return NextResponse.json(remote.ok ? remote.data : { error: remote.error }, {
    status: remote.status,
    headers,
  });
}
