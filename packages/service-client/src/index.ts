export type LogLevel = 'info' | 'warn' | 'error';

export function logStructured(
  level: LogLevel,
  service: string,
  event: string,
  fields: Record<string, unknown> = {}
): void {
  const payload = JSON.stringify({
    level,
    service,
    event,
    timestamp: new Date().toISOString(),
    ...fields,
  });

  if (level === 'error') {
    console.error(payload);
  } else if (level === 'warn') {
    console.warn(payload);
  } else {
    console.log(payload);
  }
}

export interface ServiceClientOptions {
  baseUrl: string;
  timeoutMs?: number;
  serviceToken?: string;
  serviceName?: string;
}

export type SafeServiceResponse<T> =
  | { ok: true; status: number; data: T; degraded: false; timedOut?: false }
  | { ok: false; status: number; error: string; degraded: true; timedOut?: boolean };

/**
 * Lightweight internal HTTP client with timeouts, auth forwarding, and
 * non-throwing graceful degradation for inter-service communication.
 */
export class ServiceHttpClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly serviceToken?: string;
  private readonly serviceName: string;

  constructor(options: ServiceClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 2500;
    this.serviceToken = options.serviceToken?.trim() || undefined;
    this.serviceName = options.serviceName || 'service-client';
  }

  async requestJsonSafe<T>(
    path: string,
    init: {
      method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
      body?: unknown;
      bearerToken?: string;
      timeoutMs?: number;
    } = {}
  ): Promise<SafeServiceResponse<T>> {
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };

    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (init.bearerToken) {
      headers.Authorization = `Bearer ${init.bearerToken}`;
    }
    if (this.serviceToken) {
      headers['X-Internal-Service-Token'] = this.serviceToken;
    }

    try {
      const response = await fetch(url, {
        method: init.method || 'GET',
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(init.timeoutMs ?? this.timeoutMs),
      });

      const text = await response.text();
      let parsed: unknown = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { raw: text };
        }
      }

      if (!response.ok) {
        const errMsg =
          (parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error?: unknown }).error === 'string'
            ? (parsed as { error: string }).error
            : `HTTP ${response.status}`);
        return { ok: false, status: response.status, error: errMsg, degraded: true };
      }

      return { ok: true, status: response.status, data: parsed as T, degraded: false };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Service request failed';
      const timedOut =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      logStructured('warn', this.serviceName, 'downstream_service_unavailable', {
        targetUrl: url,
        error: msg,
        timedOut,
      });
      return {
        ok: false,
        status: timedOut ? 504 : 503,
        error: msg,
        degraded: true,
        timedOut,
      };
    }
  }
}
