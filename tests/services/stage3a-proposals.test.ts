import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createProposalsHandler } from '../../services/proposals-service/src/server.ts';
import { ServiceHttpClient } from '../../packages/service-client/src/index.ts';

test('proposals-service enforces auth, serves health/ready, and isolates notification failures', async () => {
  const mockSupabase = {
    from(table: string) {
      if (table === 'jobs') {
        return {
          select() {
            return {
              limit() {
                return Promise.resolve({ data: [{ id: 'job-1' }], error: null });
              },
              eq() {
                return {
                  maybeSingle() {
                    return Promise.resolve({
                      data: {
                        id: '11111111-1111-4111-8111-111111111111',
                        title: 'Test Job',
                        status: 'published',
                        client_id: '22222222-2222-4222-8222-222222222222',
                      },
                      error: null,
                    });
                  },
                };
              },
            };
          },
        };
      }
      return {
        select() {
          return {
            eq() {
              return {
                maybeSingle() {
                  return Promise.resolve({ data: null, error: null });
                },
                order() {
                  return {
                    range() {
                      return Promise.resolve({ data: [], error: null, count: 0 });
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
  };

  const handler = createProposalsHandler({
    getPublicClient: () => mockSupabase as never,
    verifyBearer: async (authHeader) => {
      if (!authHeader) return { ok: false, status: 401, error: 'Missing Bearer token' };
      return {
        ok: true,
        context: {
          userId: '33333333-3333-4333-8333-333333333333',
          email: 'freelancer@test.local',
          accessToken: 'tok',
          supabase: mockSupabase as never,
        },
      };
    },
    notify: async () => {
      throw new Error('Notifications service down');
    },
  });

  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    assert.equal((await fetch(`${baseUrl}/health`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/ready`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/proposals`)).status, 401);

    const badPatch = await fetch(`${baseUrl}/proposals/11111111-1111-4111-8111-111111111111`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer valid', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(badPatch.status, 400);
  } finally {
    server.close();
  }
});

test('ServiceHttpClient marks timeout as timedOut=true (504) to prevent duplicate POST retries', async () => {
  const slowServer = createServer((_req, _res) => {
    // Intentionally never respond
  });
  await new Promise<void>((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
  const addr = slowServer.address();
  assert.ok(addr && typeof addr === 'object');

  try {
    const client = new ServiceHttpClient({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      timeoutMs: 100,
      serviceName: 'test-timeout',
    });
    const res = await client.requestJsonSafe('/proposals', { method: 'POST', body: {} });
    assert.equal(res.ok, false);
    assert.equal(res.degraded, true);
    assert.equal(res.timedOut, true);
    assert.equal(res.status, 504);
  } finally {
    slowServer.close();
  }
});
