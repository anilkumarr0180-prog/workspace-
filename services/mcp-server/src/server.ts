 import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/server';
import {
  NodeStreamableHTTPServerTransport,
  hostHeaderValidation,
  originValidation,
} from '@modelcontextprotocol/node';
import type { McpServerConfig } from './config.ts';
import {
  authenticateBearerRequest,
  buildProtectedResourceMetadata,
  type AuthenticatedMcpContext,
  type SupabaseAuthFactory,
} from './auth.ts';
import {
  InMemorySlidingWindowRateLimitStore,
  type RateLimitResult,
  type RateLimitStore,
} from './rate-limit.ts';
import { registerReadOnlyTools } from './tools/register-read-tools.ts';
import { registerJobTools } from './tools/register-job-tools.ts';
import { registerProposalTools } from './tools/register-proposal-tools.ts';
import { registerMessagingTools } from './tools/register-messaging-tools.ts';
import { registerMeetingTools } from './tools/register-meeting-tools.ts';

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

export interface McpHandlerDeps {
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
  }) => void;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>
) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

export function isTrustedProxyAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  const normalized = remoteAddress.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized.startsWith('127.') ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1' ||
    normalized.startsWith('::ffff:127.')
  );
}

export function getClientIp(req: IncomingMessage, trustProxy: boolean): string {
  const remoteAddress = req.socket?.remoteAddress || 'unknown';
  if (trustProxy && isTrustedProxyAddress(req.socket?.remoteAddress)) {
    const xff = req.headers['x-forwarded-for'];
    const raw = Array.isArray(xff) ? xff[0] : xff;
    const firstIp = raw?.split(',')[0]?.trim();
    if (firstIp) return firstIp;
  }
  return remoteAddress;
}

function sendRateLimited(res: ServerResponse, result: RateLimitResult) {
  sendJson(
    res,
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

/**
 * Creates a stateless, request-isolated HTTP request handler with:
 * - Host header validation (DNS rebinding protection)
 * - Origin header validation
 * - Pre-auth IP rate limiting & post-auth per-user / per-OAuth-client rate limiting
 * - GET /health
 * - GET /.well-known/oauth-protected-resource (RFC 9728)
 * - POST|GET|DELETE /mcp (Streamable HTTP transport with Bearer JWT auth)
 */
export function createMcpHttpHandler(deps: McpHandlerDeps) {
  const validateHost = hostHeaderValidation(deps.config.allowedHosts);
  const validateOrigin = originValidation(deps.config.allowedOrigins);
  const rateLimitStore =
    deps.rateLimitStore ?? new InMemorySlidingWindowRateLimitStore();

  return async function handleRequest(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    const startedAt = Date.now();

    if (!validateHost(req, res)) {
      return;
    }
    if (!validateOrigin(req, res)) {
      return;
    }

    const url = new URL(req.url || '/', deps.config.publicUrl);
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();
    const clientIp = getClientIp(req, deps.config.trustProxy);

    const ipRate = await rateLimitStore.consume(
      `ip:${clientIp}:${pathname}`,
      deps.config.rateLimit.unauthIpLimit,
      deps.config.rateLimit.windowMs
    );
    if (!ipRate.allowed) {
      sendRateLimited(res, ipRate);
      return;
    }

    if (method === 'GET' && pathname === '/health') {
      sendJson(res, 200, {
        status: 'ok',
        service: 'workspace-mcp-server',
        phase: 'phase-1-read-only',
      });
      return;
    }

    if (method === 'GET' && pathname === '/.well-known/oauth-protected-resource') {
      sendJson(res, 200, buildProtectedResourceMetadata(deps.config));
      return;
    }

    if (pathname !== '/mcp') {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, POST, DELETE' });
      return;
    }

    const authResult = await authenticateBearerRequest(
      req.headers.authorization,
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
      });
      sendJson(
        res,
        401,
        { error: 'unauthorized', error_description: authResult.error },
        { 'WWW-Authenticate': authResult.wwwAuthenticate }
      );
      return;
    }

    const ctx = authResult.context;

    // Post-auth per-user rate limit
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
      sendRateLimited(res, userRate);
      return;
    }

    // Post-auth per-OAuth-client rate limit (when client_id claim is present)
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
        sendRateLimited(res, clientRate);
        return;
      }
    }

    const server = createWorkspaceMcpServer(ctx);
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on('close', () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);

      deps.onAuditLog?.({
        requestId: ctx.requestId,
        userId: ctx.userId,
        clientId: ctx.clientId,
        method,
        path: pathname,
        statusCode: res.statusCode || 200,
        durationMs: Date.now() - startedAt,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal MCP error';
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: '2.0',
          error: { code: -32603, message },
          id: null,
        });
      }
      deps.onAuditLog?.({
        requestId: ctx.requestId,
        userId: ctx.userId,
        clientId: ctx.clientId,
        method,
        path: pathname,
        statusCode: 500,
        durationMs: Date.now() - startedAt,
      });
    }
  };
}
