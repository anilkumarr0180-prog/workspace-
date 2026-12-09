import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createMcpHttpHandler } from '../../services/mcp-server/src/server.ts';
import type { McpServerConfig } from '../../services/mcp-server/src/config.ts';

const TEST_CONFIG: McpServerConfig = {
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
    unauthIpLimit: 100,
    userLimit: 100,
    oauthClientLimit: 200,
  },
};

function makeFakeUserScopedSupabase(token: string): SupabaseClient {
  const userByToken: Record<string, { id: string; email: string }> = {
    'valid-token-alice': { id: 'user-alice', email: 'alice@example.com' },
    'valid-token-bob': { id: 'user-bob', email: 'bob@example.com' },
  };

  const buildQuery = (table: string) => {
    const eqs: Record<string, unknown> = {};
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (col: string, val: unknown) => {
        eqs[col] = val;
        return builder;
      },
      in: () => builder,
      or: () => builder,
      gte: () => builder,
      order: () => builder,
      limit: () => builder,
      range: () => builder,
      maybeSingle: async () => {
        if (table === 'profiles') {
          const uid = eqs.id as string;
          return {
            data: {
              id: uid,
              username: uid === 'user-alice' ? 'alice_dev' : 'bob_client',
              full_name: uid === 'user-alice' ? 'Alice Dev' : 'Bob Client',
              avatar_url: null,
              title: 'Engineer',
              bio: 'Bio',
              hourly_rate: 75,
              skills_overview: null,
              active_mode: uid === 'user-alice' ? 'freelancer' : 'client',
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
        if (table === 'jobs') {
          resolve({
            data: [
              {
                id: '11111111-1111-4111-8111-111111111111',
                client_id: 'user-bob',
                title: 'Build MCP Integration',
                description: 'Need TypeScript engineer',
                project_type: 'fixed',
                budget_min: 1500,
                experience_level: 'expert',
                duration: '1_to_3_months',
                status: 'published',
                proposals_count: 2,
                created_at: new Date().toISOString(),
              },
            ],
            count: 1,
            error: null,
          });
          return;
        }
        if (table === 'contracts') {
          const caller = userByToken[token]?.id;
          resolve({
            data: [
              {
                id: '22222222-2222-4222-8222-222222222222',
                proposal_id: '33333333-3333-4333-8333-333333333333',
                job_id: '11111111-1111-4111-8111-111111111111',
                client_id: 'user-bob',
                freelancer_id: caller,
                contract_type: 'hourly',
                title: `Contract for ${caller}`,
                allow_manual_time: false,
                status: 'active',
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
            ],
            count: 1,
            error: null,
          });
          return;
        }
        resolve({ data: [], count: 0, error: null });
      },
    };
    return builder;
  };

  return {
    auth: {
      getUser: async (jwt: string) => {
        const u = userByToken[jwt];
        if (!u) return { data: { user: null }, error: { message: 'Invalid JWT' } };
        return { data: { user: u }, error: null };
      },
    },
    from: (table: string) => buildQuery(table),
  } as unknown as SupabaseClient;
}

async function startTestServer(): Promise<{ server: Server; baseUrl: string }> {
  const handler = createMcpHttpHandler({
    config: TEST_CONFIG,
    supabaseFactory: {
      createUserScopedClient: (token) => makeFakeUserScopedSupabase(token),
    },
  });

  const server = createServer((req, res) => {
    void handler(req, res);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function parseMcpResponse<T>(res: Response): Promise<T> {
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('text/event-stream')) {
    const text = await res.text();
    const dataLine = text
      .split('\n')
      .find((line) => line.startsWith('data: '));
    assert.ok(dataLine, `Expected SSE data line in response: ${text}`);
    return JSON.parse(dataLine.slice('data: '.length)) as T;
  }
  return (await res.json()) as T;
}

test('MCP Streamable HTTP Server: health, PRM, auth rejection, tool listing, and user-scoped execution', async () => {
  const { server, baseUrl } = await startTestServer();

  try {
    // 1. Health endpoint
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { status: string; phase: string };
    assert.equal(healthJson.status, 'ok');
    assert.equal(healthJson.phase, 'phase-1-read-only');

    // 2. OAuth Protected Resource Metadata (RFC 9728)
    const prmRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
    assert.equal(prmRes.status, 200);
    const prmJson = (await prmRes.json()) as {
      resource: string;
      authorization_servers: string[];
    };
    assert.equal(prmJson.resource, TEST_CONFIG.publicUrl);
    assert.deepEqual(prmJson.authorization_servers, ['https://example.supabase.co/auth/v1']);

    // 3. Unauthenticated /mcp returns 401 with WWW-Authenticate
    const unauthRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(unauthRes.status, 401);
    const wwwAuth = unauthRes.headers.get('www-authenticate') || '';
    assert.ok(wwwAuth.includes('resource_metadata="http://127.0.0.1:4000/.well-known/oauth-protected-resource"'));

    // 4. Invalid Bearer token returns 401
    const badAuthRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer expired-or-revoked-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(badAuthRes.status, 401);

    // 5. Valid Bearer token: tools/list returns ONLY the 5 Phase 1 read-only tools
    const listRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer valid-token-alice',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(listRes.status, 200);
    const listJson = await parseMcpResponse<{
      result: { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> };
    }>(listRes);
    const toolNames = listJson.result.tools.map((t) => t.name).sort();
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
    const readOnlyNames = new Set([
      'get_job_details',
      'get_my_account',
      'get_my_contracts',
      'get_my_profile',
      'list_my_jobs',
      'search_jobs',
    ]);
    for (const tool of listJson.result.tools) {
      assert.equal(tool.annotations?.readOnlyHint, readOnlyNames.has(tool.name));
    }

    // 6. Call get_my_account as Alice
    const acctRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer valid-token-alice',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'get_my_account', arguments: {} },
      }),
    });
    assert.equal(acctRes.status, 200);
    const acctJson = await parseMcpResponse<{
      result: { structuredContent: { account: { id: string; username: string } } };
    }>(acctRes);
    assert.equal(acctJson.result.structuredContent.account.id, 'user-alice');
    assert.equal(acctJson.result.structuredContent.account.username, 'alice_dev');

    // 7. Call search_jobs
    const jobsRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer valid-token-alice',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'search_jobs', arguments: { query: 'MCP' } },
      }),
    });
    assert.equal(jobsRes.status, 200);
    const jobsJson = await parseMcpResponse<{
      result: { structuredContent: { total: number; jobs: Array<{ title: string }> } };
    }>(jobsRes);
    assert.equal(jobsJson.result.structuredContent.total, 1);
    assert.equal(jobsJson.result.structuredContent.jobs[0].title, 'Build MCP Integration');

    // 8. Tool schema validation: invalid UUID on get_job_details
    const badSchemaRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer valid-token-alice',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'get_job_details', arguments: { jobId: 'not-a-uuid' } },
      }),
    });
    assert.equal(badSchemaRes.status, 200);
    const badSchemaJson = await parseMcpResponse<{
      error?: { code: number; message: string };
      result?: { isError?: boolean };
    }>(badSchemaRes);
    assert.ok(badSchemaJson.error || badSchemaJson.result?.isError);

    // 9. Cross-user isolation & role perspective: Bob gets Bob's account/contracts, never Alice's
    const bobAcctRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer valid-token-bob',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'get_my_account', arguments: {} },
      }),
    });
    assert.equal(bobAcctRes.status, 200);
    const bobAcctJson = await parseMcpResponse<{
      result: { structuredContent: { account: { id: string; activeMode: string } } };
    }>(bobAcctRes);
    assert.equal(bobAcctJson.result.structuredContent.account.id, 'user-bob');
    assert.equal(bobAcctJson.result.structuredContent.account.activeMode, 'client');

    const bobContractsRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer valid-token-bob',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'get_my_contracts', arguments: { as: 'client', status: 'active' } },
      }),
    });
    assert.equal(bobContractsRes.status, 200);
    const bobContractsJson = await parseMcpResponse<{
      result: { structuredContent: { total: number; contracts: Array<{ title: string }> } };
    }>(bobContractsRes);
    assert.equal(bobContractsJson.result.structuredContent.total, 1);
    assert.equal(bobContractsJson.result.structuredContent.contracts[0].title, 'Contract for user-bob');

    // 10. Unsupported HTTP method / unknown path
    const methodRes = await fetch(`${baseUrl}/mcp`, { method: 'PUT' });
    assert.equal(methodRes.status, 405);
    const notFoundRes = await fetch(`${baseUrl}/unknown`);
    assert.equal(notFoundRes.status, 404);
  } finally {
    server.close();
  }
});
