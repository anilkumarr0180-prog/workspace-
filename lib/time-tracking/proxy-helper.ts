import { getValidatedAccessToken } from '@/lib/supabase/server';
import { ServiceHttpClient } from '@/packages/service-client/src/index';

export interface TimeTrackingForwardOptions {
  method?: 'GET' | 'POST' | 'DELETE';
  body?: unknown;
  timeoutMs?: number;
}

/**
 * Forwards an authenticated Server Action call to TIME_TRACKING_SERVICE_URL when configured.
 * Returns null when TIME_TRACKING_SERVICE_URL is unset or on immediate connection failure
 * so the caller can execute the original in-process implementation (Vercel & fallback safe).
 * Never falls back after an ambiguous non-GET timeout (returns error with code GATEWAY_TIMEOUT).
 */
export async function callTimeTrackingService<T extends Record<string, unknown>>(
  path: string,
  options: TimeTrackingForwardOptions = {}
): Promise<T | null> {
  const baseUrl = process.env.TIME_TRACKING_SERVICE_URL?.trim();
  if (!baseUrl) return null;

  const token = await getValidatedAccessToken();
  if (!token) {
    return {
      success: false,
      error: 'Authentication required.',
      code: 'UNAUTHENTICATED',
    } as unknown as T;
  }

  const method = options.method || 'GET';
  const client = new ServiceHttpClient({
    baseUrl,
    timeoutMs: options.timeoutMs ?? (method === 'GET' ? 3000 : 5000),
    serviceName: 'workspace-web',
  });

  const remote = await client.requestJsonSafe<T>(path, {
    method,
    body: options.body,
    bearerToken: token,
  });

  if (remote.timedOut && method !== 'GET') {
    return {
      success: false,
      error: 'Time tracking service timed out; please refresh before retrying.',
      code: 'GATEWAY_TIMEOUT',
    } as unknown as T;
  }

  if (remote.degraded && remote.status >= 500) {
    return null;
  }

  if (remote.ok) {
    return remote.data;
  }

  return {
    success: false,
    error: remote.error,
  } as unknown as T;
}
