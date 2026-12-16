import { NextResponse } from 'next/server';
import { getValidatedAccessToken } from '@/lib/supabase/server';
import { ServiceHttpClient } from '@/packages/service-client/src/index';

export interface MessagingForwardOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  timeoutMs?: number;
}

/**
 * Forwards an authenticated JSON request to MESSAGING_SERVICE_URL when configured.
 * Returns null when MESSAGING_SERVICE_URL is unset or on immediate connection failure
 * so the caller can execute the original in-process implementation.
 * Never falls back after an ambiguous non-GET timeout (returns 504 instead).
 */
export async function forwardToMessagingService(
  path: string,
  options: MessagingForwardOptions = {}
): Promise<NextResponse | null> {
  const baseUrl = process.env.MESSAGING_SERVICE_URL?.trim();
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
      { error: 'Messaging service timed out; please refresh before retrying.' },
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

/**
 * Forwards an authenticated multipart/form-data upload to MESSAGING_SERVICE_URL.
 */
export async function forwardFormDataToMessagingService(
  path: string,
  formData: FormData,
  timeoutMs = 15000
): Promise<NextResponse | null> {
  const baseUrl = process.env.MESSAGING_SERVICE_URL?.trim();
  if (!baseUrl) return null;

  const token = await getValidatedAccessToken();
  if (!token) {
    return NextResponse.json(
      { error: 'Authentication required.', code: 'UNAUTHENTICATED' },
      { status: 401 }
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
      },
      body: formData,
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed: Record<string, unknown>;
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      parsed = { error: text || 'Unexpected response from messaging service' };
    }
    return NextResponse.json(parsed, { status: res.status });
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'AbortError') {
      return NextResponse.json(
        { error: 'Messaging service timed out uploading attachment.' },
        { status: 504 }
      );
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}
