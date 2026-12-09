import {
  McpServer,
  WebStandardStreamableHTTPServerTransport,
  hostHeaderValidationResponse,
  originValidationResponse,
} from '@modelcontextprotocol/server';
import type { McpServerConfig } from '../../services/mcp-server/src/config.ts';
import {
  authenticateBearerRequest,
  buildProtectedResourceMetadata,
  type AuthenticatedMcpContext,
  type SupabaseAuthFactory,
} from '../../services/mcp-server/src/auth.ts';
import {
  InMemorySlidingWindowRateLimitStore,
  type RateLimitResult,
  type RateLimitStore,
} from '../../services/mcp-server/src/rate-limit.ts';
import { registerReadOnlyTools } from '../../services/mcp-server/src/tools/register-read-tools.ts';
import { registerJobTools } from '../../services/mcp-server/src/tools/register-job-tools.ts';
import { registerProposalTools } from '../../services/mcp-server/src/tools/register-proposal-tools.ts';
import { registerMessagingTools } from '../../services/mcp-server/src/tools/register-messaging-tools.ts';
import { registerMeetingTools } from '../../services/mcp-server/src/tools/register-meeting-tools.ts';

export interface WebMcpHandlerDeps {
  config: McpServerConfig;
  supabaseFactory?: SupabaseAuthFactory;
  rateLimitStore?: RateLimitStore;
  onAuditLog?: (entry: {
    requestId: string;
    userId: string | null;
    clientId: string | null;
    method: string;
    path: string;
    statusCode: number;
    durationMs: number;
    authReason?: string;
    hasAuthHeader?: boolean;
  }) => void;
}

export function createWorkspaceMcpServer(ctx: AuthenticatedMcpContext): McpServer {
  const server = new McpServer({
    name: 'workspace-mcp-server',
    version: '0.1.0',
  });

  registerReadOnlyTools(server, ctx);
  registerJobTools(server, ctx);
  registerProposalTools(server, ctx);
  registerMessagingTools(server, ctx);
  registerMeetingTools(server, ctx);
  return server;
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

function sendRateLimited(result: RateLimitResult): Response {
  return jsonResponse(
    429,
    {
      error: 'rate_limit_exceeded',
      error_description: 'Too many requests. Please retry later.',
    },
    {
      'Retry-After': String(result.retryAfterSeconds),
      'X-RateLimit-Limit': String(result.limit),
      'X-RateLimit-Remaining': String(result.remaining),
      'X-RateLimit-Reset': String(result.resetAtEpochSeconds),
    }
  );
}

export function getWebClientIp(req: Request, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = req.headers.get('x-forwarded-for');
    const firstIp = xff?.split(',')[0]?.trim();
    if (firstIp) return firstIp;

    const realIp = req.headers.get('x-real-ip')?.trim();
    if (realIp) return realIp;
  }
  return 'unknown';
}

function withCorsHeaders(
  response: Response,
  originHeader: string | null
): Response {
  if (!originHeader) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', originHeader);
  headers.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  headers.set(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID'
  );
  headers.set(
    'Access-Control-Expose-Headers',
    'WWW-Authenticate, Mcp-Session-Id'
  );
  headers.append('Vary', 'Origin');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function attachStreamCleanup(response: Response, cleanup: () => void): Response {
  if (!response.body) {
    cleanup();
    return response;
  }

  const reader = response.body.getReader();
  const wrappedBody = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          cleanup();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        cleanup();
        controller.error(err);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        cleanup();
      }
    },
  });

  return new Response(wrappedBody, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * Creates a stateless, request-isolated Web-standard HTTP handler compatible
 * with Next.js App Router route handlers (Node.js runtime) on Vercel:
 * - Host header validation (DNS rebinding protection)
 * - Origin header validation
 * - Pre-auth IP rate limiting & post-auth per-user / per-OAuth-client rate limiting
 * - GET /health
 * - GET /.well-known/oauth-protected-resource (RFC 9728)
 * - POST|GET|DELETE /mcp (WebStandardStreamableHTTPServerTransport with Bearer JWT auth)
 */
export function createWebMcpHandler(deps: WebMcpHandlerDeps) {
  const rateLimitStore =
    deps.rateLimitStore ?? new InMemorySlidingWindowRateLimitStore();

  return async function handleWebMcpRequest(req: Request): Promise<Response> {
    const startedAt = Date.now();

    const hostRejection = hostHeaderValidationResponse(req, deps.config.allowedHosts);
    if (hostRejection) {
      return hostRejection;
    }

    const originHeader = req.headers.get('origin');
    const originRejection = originValidationResponse(req, deps.config.allowedOrigins);
    if (originRejection) {
      return originRejection;
    }

    const url = new URL(req.url, deps.config.publicUrl);
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      return withCorsHeaders(
        new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } }),
        originHeader
      );
    }

    const clientIp = getWebClientIp(req, deps.config.trustProxy);

    const ipRate = await rateLimitStore.consume(
      `ip:${clientIp}:${pathname}`,
      deps.config.rateLimit.unauthIpLimit,
      deps.config.rateLimit.windowMs
    );
    if (!ipRate.allowed) {
      return sendRateLimited(ipRate);
    }

    if (method === 'GET' && pathname === '/health') {
      return withCorsHeaders(
        jsonResponse(200, {
          status: 'ok',
          service: 'workspace-mcp-server',
          phase: 'phase-1-read-only',
        }),
        originHeader
      );
    }

    if (
      method === 'GET' &&
      (pathname === '/.well-known/oauth-protected-resource' ||
        pathname === '/.well-known/oauth-protected-resource/mcp')
    ) {
      return withCorsHeaders(
        jsonResponse(200, buildProtectedResourceMetadata(deps.config)),
        originHeader
      );
    }

    if (pathname !== '/mcp') {
      return withCorsHeaders(jsonResponse(404, { error: 'Not found' }), originHeader);
    }

    if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
      return withCorsHeaders(
        jsonResponse(
          405,
          { error: 'Method not allowed' },
          { Allow: 'GET, POST, DELETE, OPTIONS' }
        ),
        originHeader
      );
    }

    const authResult = await authenticateBearerRequest(
      req.headers.get('authorization') ?? undefined,
      deps.config,
      deps.supabaseFactory
    );

    if (!authResult.ok) {
      deps.onAuditLog?.({
        requestId: 'unauthenticated',
        userId: null,
        clientId: null,
        method,
        path: pathname,
        statusCode: 401,
        durationMs: Date.now() - startedAt,
        authReason: authResult.reason,
        hasAuthHeader: req.headers.has('authorization'),
      });
      return withCorsHeaders(
        jsonResponse(
          401,
          { error: 'unauthorized', error_description: authResult.error },
          { 'WWW-Authenticate': authResult.wwwAuthenticate }
        ),
        originHeader
      );
    }

    const ctx = authResult.context;

    const userRate = await rateLimitStore.consume(
      `user:${ctx.userId}`,
      deps.config.rateLimit.userLimit,
      deps.config.rateLimit.windowMs
    );
    if (!userRate.allowed) {
      deps.onAuditLog?.({
        requestId: ctx.requestId,
        userId: ctx.userId,
        clientId: ctx.clientId,
        method,
        path: pathname,
        statusCode: 429,
        durationMs: Date.now() - startedAt,
      });
      return sendRateLimited(userRate);
    }

    if (ctx.clientId) {
      const clientRate = await rateLimitStore.consume(
        `oauth_client:${ctx.clientId}`,
        deps.config.rateLimit.oauthClientLimit,
        deps.config.rateLimit.windowMs
      );
      if (!clientRate.allowed) {
        deps.onAuditLog?.({
          requestId: ctx.requestId,
          userId: ctx.userId,
          clientId: ctx.clientId,
          method,
          path: pathname,
          statusCode: 429,
          durationMs: Date.now() - startedAt,
        });
        return sendRateLimited(clientRate);
      }
    }

    const server = createWorkspaceMcpServer(ctx);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      req.signal?.removeEventListener('abort', onAbort);
      void transport.close();
      void server.close();
    };
    const onAbort = () => cleanup();

    if (req.signal?.aborted) {
      cleanup();
      return jsonResponse(499, {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Request aborted' },
        id: null,
      });
    }
    req.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      await server.connect(transport);
      const response = await transport.handleRequest(req);

      deps.onAuditLog?.({
        requestId: ctx.requestId,
        userId: ctx.userId,
        clientId: ctx.clientId,
        method,
        path: pathname,
        statusCode: response.status,
        durationMs: Date.now() - startedAt,
      });

      return withCorsHeaders(attachStreamCleanup(response, cleanup), originHeader);
    } catch (err) {
      cleanup();
      const message = err instanceof Error ? err.message : 'Internal MCP error';
      deps.onAuditLog?.({
        requestId: ctx.requestId,
        userId: ctx.userId,
        clientId: ctx.clientId,
        method,
        path: pathname,
        statusCode: 500,
        durationMs: Date.now() - startedAt,
      });
      return jsonResponse(500, {
        jsonrpc: '2.0',
        error: { code: -32603, message },
        id: null,
      });
    }
  };
}
