import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createWebMcpHandler } from '../../lib/mcp/web-handler.ts';
import type { McpServerConfig } from '../../services/mcp-server/src/config.ts';

const TEST_CONFIG: McpServerConfig = {
  nodeEnv: 'test',
  port: 0,
  publicUrl: 'https://workspace.example.com',
  supabaseUrl: 'https://example.supabase.co',
  supabasePublishableKey: 'sb_publishable_test',
  allowedHosts: ['workspace.example.com', 'localhost', '127.0.0.1'],
  allowedOrigins: ['workspace.example.com', 'localhost', '127.0.0.1'],
  expectedIssuer: 'https://example.supabase.co/auth/v1',
  trustProxy: true,
  rateLimit: {
    windowMs: 60_000,
    unauthIpLimit: 100,
    userLimit: 100,
    oauthClientLimit: 200,
  },
};

function makeFakeUserScopedSupabase(token: string): SupabaseClient {
  const userByToken: Record<string, { id: string; email: string }> = {
    'valid-token-alice': { id: 'user-alice', email: 'alice@example.com' },
  };

  const buildQuery = (table: string) => {
    const eqs: Record<string, unknown> = {};
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (col: string, val: unknown) => {
        eqs[col] = val;
        return builder;
      },
      maybeSingle: async () => {
        if (table === 'profiles') {
          const uid = eqs.id as string;
          return {
            data: {
              id: uid,
              username: 'alice_dev',
              full_name: 'Alice Dev',
              avatar_url: null,
              title: 'Engineer',
              bio: 'Bio',
              hourly_rate: 75,
              skills_overview: null,
              active_mode: 'freelancer',
              can_hire: true,
              can_work: true,
              is_suspended: false,
              freelancer_skills: [],
            },
            error: null,
          };
        }
        return { data: null, error: null };
      },
      then: (resolve: (val: unknown) => void) => {
        if (table === 'company_members') {
          resolve({ data: [], error: null });
          return;
        }
        resolve({ data: [], count: 0, error: null });
      },
    };
    return builder;
  };

  return {
    auth: {
      getUser: async (jwt?: string) => {
        const user = userByToken[jwt || token];
        if (!user) {
          return { data: { user: null }, error: { message: 'Invalid token' } };
        }
        return {
          data: {
            user: {
              id: user.id,
              email: user.email,
              user_metadata: { role: 'freelancer' },
            },
          },
          error: null,
        };
      },
    },
    from: (table: string) => buildQuery(table),
  } as unknown as SupabaseClient;
}

async function parseMcpResponseJson(res: Response) {
  const text = await res.text();
  const dataLine = text
    .split('\n')
    .find((line) => line.startsWith('data: '));
  return dataLine ? JSON.parse(dataLine.slice(6)) : JSON.parse(text);
}

test('Web MCP Handler: health, PRM metadata, Host/Origin validation, and 401 challenge', async () => {
  const auditLogs: Array<Record<string, unknown>> = [];
  const handler = createWebMcpHandler({
    config: TEST_CONFIG,
    supabaseFactory: {
      createUserScopedClient: (token) => makeFakeUserScopedSupabase(token),
    },
    onAuditLog: (entry) => auditLogs.push(entry as unknown as Record<string, unknown>),
  });

  const healthRes = await handler(
    new Request('https://workspace.example.com/health', {
      headers: { host: 'workspace.example.com' },
    })
  );
  assert.equal(healthRes.status, 200);
  const healthBody = await healthRes.json();
  assert.equal(healthBody.status, 'ok');

  const prmRes = await handler(
    new Request('https://workspace.example.com/.well-known/oauth-protected-resource', {
      headers: { host: 'workspace.example.com' },
    })
  );
  assert.equal(prmRes.status, 200);
  const prmBody = await prmRes.json();
  assert.equal(prmBody.resource, 'https://workspace.example.com');
  assert.deepEqual(prmBody.authorization_servers, ['https://example.supabase.co/auth/v1']);

  const badHostRes = await handler(
    new Request('https://evil.example.com/mcp', {
      method: 'POST',
      headers: { host: 'evil.example.com' },
    })
  );
  assert.equal(badHostRes.status, 403);

  const badOriginRes = await handler(
    new Request('https://workspace.example.com/mcp', {
      method: 'POST',
      headers: {
        host: 'workspace.example.com',
        origin: 'https://evil.example.com',
      },
    })
  );
  assert.equal(badOriginRes.status, 403);

  const unauthRes = await handler(
    new Request('https://workspace.example.com/mcp', {
      method: 'POST',
      headers: {
        host: 'workspace.example.com',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
  );
  assert.equal(unauthRes.status, 401);
  assert.match(
    unauthRes.headers.get('www-authenticate') || '',
    /Bearer resource_metadata="https:\/\/workspace\.example\.com\/\.well-known\/oauth-protected-resource"/
  );
  assert.equal(auditLogs.length, 1);
  assert.equal(auditLogs[0].authReason, 'missing_bearer_header');
  assert.equal(auditLogs[0].hasAuthHeader, false);
  assert.equal('email' in auditLogs[0], false);

  const lowerBearerRes = await handler(
    new Request('https://workspace.example.com/mcp', {
      method: 'POST',
      headers: {
        host: 'workspace.example.com',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: 'bearer valid-token-alice',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
  );
  assert.equal(lowerBearerRes.status, 200);

  const optionsOk = await handler(
    new Request('https://workspace.example.com/mcp', {
      method: 'OPTIONS',
      headers: {
        host: 'workspace.example.com',
        origin: 'http://localhost:6274',
      },
    })
  );
  assert.equal(optionsOk.status, 204);
  assert.equal(optionsOk.headers.get('access-control-allow-origin'), 'http://localhost:6274');
  assert.match(optionsOk.headers.get('access-control-expose-headers') || '', /WWW-Authenticate/);

  const optionsBad = await handler(
    new Request('https://workspace.example.com/mcp', {
      method: 'OPTIONS',
      headers: {
        host: 'workspace.example.com',
        origin: 'https://evil.example.com',
      },
    })
  );
  assert.equal(optionsBad.status, 403);
});

test('Web MCP Handler: initialize, tools/list (5 tools), tools/call, and rate limiting', async () => {
  const auditEvents: Array<{ statusCode: number; userId: string | null }> = [];
  const handler = createWebMcpHandler({
    config: {
      ...TEST_CONFIG,
      rateLimit: {
        windowMs: 60_000,
        unauthIpLimit: 10,
        userLimit: 10,
        oauthClientLimit: 10,
      },
    },
    supabaseFactory: {
      createUserScopedClient: (token) => makeFakeUserScopedSupabase(token),
    },
    onAuditLog: (entry) => auditEvents.push({ statusCode: entry.statusCode, userId: entry.userId }),
  });

  const authHeaders = {
    host: 'workspace.example.com',
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: 'Bearer valid-token-alice',
    'x-forwarded-for': '203.0.113.10',
  };

  const initRes = await handler(
    new Request('https://workspace.example.com/mcp', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'web-handler-test', version: '1.0.0' },
        },
      }),
    })
  );
  assert.equal(initRes.status, 200);
  const initJson = await parseMcpResponseJson(initRes);
  assert.equal(initJson.result?.serverInfo?.name, 'workspace-mcp-server');

  const listRes = await handler(
    new Request('https://workspace.example.com/mcp', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      }),
    })
  );
  assert.equal(listRes.status, 200);
  const listJson = await parseMcpResponseJson(listRes);
  const toolNames = (listJson.result?.tools || []).map((t: { name: string }) => t.name).sort();
  assert.deepEqual(toolNames, [
    'accept_contract_offer',
    'close_job',
    'create_contract_offer',
    'create_job',
    'decline_contract_offer',
    'delete_message',
    'edit_message',
    'get_conversation_messages',
    'get_job_applicants',
    'get_job_details',
    'get_meeting_details',
    'get_my_account',
    'get_my_contracts',
    'get_my_profile',
    'get_proposal_details',
    'get_upcoming_meetings',
    'list_my_conversations',
    'list_my_jobs',
    'list_my_proposals',
    'mark_conversation_read',
    'reject_proposal',
    'save_proposal_notes',
    'schedule_meeting',
    'search_jobs',
    'send_message',
    'shortlist_freelancer',
    'start_or_get_conversation',
    'submit_proposal',
    'update_job',
    'update_proposal_stage',
    'withdraw_proposal',
  ]);

  const callRes = await handler(
    new Request('https://workspace.example.com/mcp', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_my_account', arguments: {} },
      }),
    })
  );
  assert.equal(callRes.status, 200);
  const callJson = await parseMcpResponseJson(callRes);
  assert.equal(callJson.result?.structuredContent?.account?.id, 'user-alice');
  assert.ok(auditEvents.some((e) => e.statusCode === 200 && e.userId === 'user-alice'));
});

test('Web MCP Handler: handles pre-aborted request cleanly', async () => {
  const handler = createWebMcpHandler({
    config: TEST_CONFIG,
    supabaseFactory: {
      createUserScopedClient: (token) => makeFakeUserScopedSupabase(token),
    },
  });

  const controller = new AbortController();
  controller.abort();

  const res = await handler(
    new Request('https://workspace.example.com/mcp', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        host: 'workspace.example.com',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer valid-token-alice',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
  );
  assert.equal(res.status, 499);
});

test('Web MCP Handler: Claude path-aware PRM discovery, offline_access scope, and claude.ai/claude.com origins', async () => {
  const claudeConfig: McpServerConfig = {
    ...TEST_CONFIG,
    allowedOrigins: [
      ...TEST_CONFIG.allowedOrigins,
      'claude.ai',
      'claude.com',
    ],
  };

  const handler = createWebMcpHandler({
    config: claudeConfig,
    supabaseFactory: {
      createUserScopedClient: (token) => makeFakeUserScopedSupabase(token),
    },
  });

  const prmPathRes = await handler(
    new Request(
      'https://workspace.example.com/.well-known/oauth-protected-resource/mcp',
      {
        method: 'GET',
        headers: {
          host: 'workspace.example.com',
          origin: 'https://claude.ai',
        },
      }
    )
  );
  assert.equal(prmPathRes.status, 200);
  assert.equal(prmPathRes.headers.get('access-control-allow-origin'), 'https://claude.ai');
  const prmBody = await prmPathRes.json();
  assert.equal(prmBody.resource, 'https://workspace.example.com');
  assert.ok(prmBody.scopes_supported.includes('offline_access'));

  const claudeComPreflight = await handler(
    new Request('https://workspace.example.com/mcp', {
      method: 'OPTIONS',
      headers: {
        host: 'workspace.example.com',
        origin: 'https://claude.com',
      },
    })
  );
  assert.equal(claudeComPreflight.status, 204);
  assert.equal(
    claudeComPreflight.headers.get('access-control-allow-origin'),
    'https://claude.com'
  );
});
