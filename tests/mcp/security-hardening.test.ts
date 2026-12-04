import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadMcpConfig, type McpServerConfig } from '../../services/mcp-server/src/config.ts';
import { authenticateBearerRequest } from '../../services/mcp-server/src/auth.ts';
import { createMcpHttpHandler, getClientIp } from '../../services/mcp-server/src/server.ts';
import { InMemorySlidingWindowRateLimitStore } from '../../services/mcp-server/src/rate-limit.ts';

function makeFakeJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${payload}.sig`;
}

function makeConfig(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    nodeEnv: 'test',
    port: 0,
    publicUrl: 'http://127.0.0.1:4000',
    supabaseUrl: 'https://example.supabase.co',
    supabasePublishableKey: 'sb_publishable_test',
    allowedHosts: ['127.0.0.1', 'localhost'],
    allowedOrigins: ['127.0.0.1', 'localhost'],
    expectedIssuer: 'https://example.supabase.co/auth/v1',
    trustProxy: false,
    rateLimit: {
      windowMs: 60_000,
      unauthIpLimit: 5,
      userLimit: 3,
      oauthClientLimit: 4,
    },
    ...overrides,
  };
}

function sendRawHttp(
  port: number,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  }
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

test('Config: production mode requires explicit MCP_ALLOWED_HOSTS', () => {
  assert.throws(
    () =>
      loadMcpConfig({
        NODE_ENV: 'production',
        NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'pk_test',
      }),
    /MCP_ALLOWED_HOSTS must be explicitly configured in production/
  );

  const prod = loadMcpConfig({
    NODE_ENV: 'production',
    NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'pk_test',
    MCP_ALLOWED_HOSTS: 'mcp.workspace.example',
    MCP_ALLOWED_ORIGINS: 'chatgpt.com',
  });
  assert.deepEqual(prod.allowedHosts, ['mcp.workspace.example']);
  assert.deepEqual(prod.allowedOrigins, ['chatgpt.com']);
});

test('Token Lifecycle: rejects expired, wrong-issuer, wrong-audience, and revoked tokens', async () => {
  const cfg = makeConfig({ expectedAudience: 'https://mcp.workspace.example' });
  const nowSec = Math.floor(Date.now() / 1000);

  let getUserCalled = false;
  const factory = {
    createUserScopedClient: () =>
      ({
        auth: {
          getUser: async (jwt: string) => {
            getUserCalled = true;
            if (jwt.includes('revoked')) {
              return { data: { user: null }, error: { message: 'Session from session_id claim in JWT does not exist' } };
            }
            return { data: { user: { id: 'user-1', email: 'u@example.com' } }, error: null };
          },
        },
      }) as unknown as SupabaseClient,
  };

  // 1. Expired JWT rejected locally before calling Supabase
  const expiredJwt = makeFakeJwt({
    sub: 'user-1',
    exp: nowSec - 60,
    iss: 'https://example.supabase.co/auth/v1',
    aud: 'https://mcp.workspace.example',
  });
  const expRes = await authenticateBearerRequest(`Bearer ${expiredJwt}`, cfg, factory);
  assert.equal(expRes.ok, false);
  assert.equal(getUserCalled, false);

  // 2. Wrong issuer rejected
  const badIssJwt = makeFakeJwt({
    sub: 'user-1',
    exp: nowSec + 300,
    iss: 'https://evil-project.supabase.co/auth/v1',
    aud: 'https://mcp.workspace.example',
  });
  const issRes = await authenticateBearerRequest(`Bearer ${badIssJwt}`, cfg, factory);
  assert.equal(issRes.ok, false);
  if (!issRes.ok) assert.equal(issRes.reason, 'invalid_issuer');

  // 2b. Missing issuer rejected when expectedIssuer is configured
  const missingIssJwt = makeFakeJwt({
    sub: 'user-1',
    exp: nowSec + 300,
    aud: 'https://mcp.workspace.example',
  });
  const missingIssRes = await authenticateBearerRequest(`Bearer ${missingIssJwt}`, cfg, factory);
  assert.equal(missingIssRes.ok, false);
  assert.equal(getUserCalled, false);
  if (!missingIssRes.ok) assert.equal(missingIssRes.reason, 'invalid_issuer');

  // 2c. Non-string issuer rejected when expectedIssuer is configured
  const nonStringIssJwt = makeFakeJwt({
    sub: 'user-1',
    exp: nowSec + 300,
    iss: 12345,
    aud: 'https://mcp.workspace.example',
  });
  const nonStringIssRes = await authenticateBearerRequest(`Bearer ${nonStringIssJwt}`, cfg, factory);
  assert.equal(nonStringIssRes.ok, false);
  assert.equal(getUserCalled, false);
  if (!nonStringIssRes.ok) assert.equal(nonStringIssRes.reason, 'invalid_issuer');

  // 3. Wrong audience rejected
  const badAudJwt = makeFakeJwt({
    sub: 'user-1',
    exp: nowSec + 300,
    iss: 'https://example.supabase.co/auth/v1',
    aud: 'authenticated',
  });
  const audRes = await authenticateBearerRequest(`Bearer ${badAudJwt}`, cfg, factory);
  assert.equal(audRes.ok, false);

  // 4. Valid JWT claims but revoked session on Supabase Auth server
  const revokedJwt = makeFakeJwt({
    sub: 'user-1',
    exp: nowSec + 300,
    iss: 'https://example.supabase.co/auth/v1',
    aud: 'https://mcp.workspace.example',
    client_id: 'revoked-client',
  });
  // pass 'revoked' marker in token string
  const revRes = await authenticateBearerRequest(`Bearer ${revokedJwt}revoked`, cfg, factory);
  assert.equal(revRes.ok, false);
  assert.equal(getUserCalled, true);

  // 5. Valid JWT + active session
  const validJwt = makeFakeJwt({
    sub: 'user-1',
    exp: nowSec + 300,
    iss: 'https://example.supabase.co/auth/v1',
    aud: 'https://mcp.workspace.example',
    client_id: 'chatgpt-client-1',
  });
  const okRes = await authenticateBearerRequest(`Bearer ${validJwt}`, cfg, factory);
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.context.userId, 'user-1');
    assert.equal(okRes.context.clientId, 'chatgpt-client-1');
  }
});

test('Host/Origin Validation, Rate Limiting (429), and MCP initialize handshake', async () => {
  const cfg = makeConfig();
  const nowSec = Math.floor(Date.now() / 1000);
  const validJwt = makeFakeJwt({
    sub: 'user-alice',
    exp: nowSec + 300,
    iss: 'https://example.supabase.co/auth/v1',
    client_id: 'client-chatgpt',
  });

  const handler = createMcpHttpHandler({
    config: cfg,
    rateLimitStore: new InMemorySlidingWindowRateLimitStore(),
    supabaseFactory: {
      createUserScopedClient: () =>
        ({
          auth: {
            getUser: async () => ({
              data: { user: { id: 'user-alice', email: 'alice@example.com' } },
              error: null,
            }),
          },
          from: () => ({}),
        }) as unknown as SupabaseClient,
    },
  });

  const server: Server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const port = addr.port;

  try {
    // 1. DNS rebinding / invalid Host header -> 403
    const badHost = await sendRawHttp(port, {
      method: 'GET',
      path: '/health',
      headers: { Host: 'evil.attacker.com' },
    });
    assert.equal(badHost.status, 403);

    // 2. Unauthorized browser Origin header -> 403
    const badOrigin = await sendRawHttp(port, {
      method: 'GET',
      path: '/health',
      headers: { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example.com' },
    });
    assert.equal(badOrigin.status, 403);

    // 3. Valid Host + allowed Origin -> 200
    const goodOrigin = await sendRawHttp(port, {
      method: 'GET',
      path: '/health',
      headers: { Host: `127.0.0.1:${port}`, Origin: 'http://localhost:3000' },
    });
    assert.equal(goodOrigin.status, 200);

    // 4. MCP initialize handshake succeeds (1st authenticated request for user-alice)
    const initRes = await sendRawHttp(port, {
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${validJwt}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    assert.ok(initRes.body.includes('workspace-mcp-server'));

    // 5. Exhaust per-user rate limit (userLimit = 3: 1 used above, 2 more allowed, 4th -> 429)
    for (let i = 0; i < 2; i++) {
      const ok = await sendRawHttp(port, {
        method: 'POST',
        path: '/mcp',
        headers: {
          Host: `127.0.0.1:${port}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${validJwt}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: i + 2, method: 'tools/list', params: {} }),
      });
      assert.equal(ok.status, 200);
    }

    const throttled = await sendRawHttp(port, {
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${validJwt}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} }),
    });
    assert.equal(throttled.status, 429);
    assert.ok(throttled.headers['retry-after']);
    assert.equal(throttled.headers['x-ratelimit-remaining'], '0');
  } finally {
    server.close();
  }
});

test('Trusted Proxy: getClientIp honors X-Forwarded-For only for loopback peers when trustProxy=true', () => {
  const makeReq = (remoteAddress: string, xff?: string) =>
    ({
      headers: xff ? { 'x-forwarded-for': xff } : {},
      socket: { remoteAddress },
    }) as unknown as IncomingMessage;

  // Trusted loopback peers with trustProxy=true
  assert.equal(getClientIp(makeReq('127.0.0.1', '203.0.113.9, 10.0.0.1'), true), '203.0.113.9');
  assert.equal(getClientIp(makeReq('::1', '203.0.113.10'), true), '203.0.113.10');
  assert.equal(getClientIp(makeReq('::ffff:127.0.0.1', '203.0.113.11'), true), '203.0.113.11');

  // Untrusted non-loopback peer with trustProxy=true -> ignores X-Forwarded-For
  assert.equal(getClientIp(makeReq('198.51.100.42', '203.0.113.9'), true), '198.51.100.42');

  // trustProxy=false -> ignores X-Forwarded-For even for loopback
  assert.equal(getClientIp(makeReq('127.0.0.1', '203.0.113.9'), false), '127.0.0.1');
});

test('Trusted Proxy HTTP Rate Limit: isolates unauth IP buckets by X-Forwarded-For behind loopback tunnel', async () => {
  const cfg = makeConfig({
    trustProxy: true,
    rateLimit: {
      windowMs: 60_000,
      unauthIpLimit: 2,
      userLimit: 10,
      oauthClientLimit: 10,
    },
  });
  const handler = createMcpHttpHandler({
    config: cfg,
    rateLimitStore: new InMemorySlidingWindowRateLimitStore(),
  });
  const server: Server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  try {
    for (let i = 0; i < 2; i++) {
      const resA = await sendRawHttp(addr.port, {
        method: 'GET',
        path: '/health',
        headers: { Host: `127.0.0.1:${addr.port}`, 'X-Forwarded-For': '198.51.100.1' },
      });
      assert.equal(resA.status, 200);
    }
    const throttledA = await sendRawHttp(addr.port, {
      method: 'GET',
      path: '/health',
      headers: { Host: `127.0.0.1:${addr.port}`, 'X-Forwarded-For': '198.51.100.1' },
    });
    assert.equal(throttledA.status, 429);

    const resB = await sendRawHttp(addr.port, {
      method: 'GET',
      path: '/health',
      headers: { Host: `127.0.0.1:${addr.port}`, 'X-Forwarded-For': '198.51.100.2' },
    });
    assert.equal(resB.status, 200);
  } finally {
    server.close();
  }
});

test('authenticateBearerRequest rejects OAuth JWTs issued before grant revocation and accepts newer ones', async () => {
  const cfg = makeConfig();
  const revokedAtSeconds = Math.floor(Date.now() / 1000) - 10;
  const revokedAtIso = new Date(revokedAtSeconds * 1000).toISOString();

  const makeFactory = () => ({
    createUserScopedClient: () =>
      ({
        auth: {
          getUser: async () => ({
            data: { user: { id: 'user-1', email: 'test@example.com' } },
            error: null,
          }),
        },
        from: (table: string) => {
          assert.equal(table, 'mcp_grant_revocations');
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: { revoked_at: revokedAtIso },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        },
      }) as unknown as SupabaseClient,
  });

  const staleToken = makeFakeJwt({
    sub: 'user-1',
    client_id: 'client-123',
    iat: revokedAtSeconds - 5,
    iss: cfg.expectedIssuer,
    exp: Math.floor(Date.now() / 1000) + 3600,
  });

  const staleRes = await authenticateBearerRequest(
    `Bearer ${staleToken}`,
    cfg,
    makeFactory()
  );
  assert.equal(staleRes.ok, false);
  if (!staleRes.ok) {
    assert.equal(staleRes.status, 401);
    assert.equal(staleRes.reason, 'grant_revoked');
  }

  const freshToken = makeFakeJwt({
    sub: 'user-1',
    client_id: 'client-123',
    iat: revokedAtSeconds + 5,
    iss: cfg.expectedIssuer,
    exp: Math.floor(Date.now() / 1000) + 3600,
  });

  const freshRes = await authenticateBearerRequest(
    `Bearer ${freshToken}`,
    cfg,
    makeFactory()
  );
  assert.equal(freshRes.ok, true);
});
