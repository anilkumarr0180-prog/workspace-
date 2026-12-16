import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createProfilesHandler } from '../../services/profiles-service/src/server.ts';
import { createJobsHandler } from '../../services/jobs-service/src/server.ts';

test('profiles-service enforces Bearer auth on /profiles/me and serves /health and /ready', async () => {
  const mockPublic = {
    from() {
      return {
        select() {
          return {
            limit() {
              return Promise.resolve({ data: [{ id: 'p-1' }], error: null });
            },
          };
        },
      };
    },
  };

  const handler = createProfilesHandler({
    getPublicClient: () => mockPublic as never,
    verifyBearer: async (authHeader) => {
      if (!authHeader) return { ok: false, status: 401, error: 'Missing token' };
      return { ok: true, context: { userId: 'u-1', email: 'u1@test.local', accessToken: 'tok', supabase: mockPublic as never } };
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
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    const ready = await fetch(`${baseUrl}/ready`);
    assert.equal(ready.status, 200);
    const unauth = await fetch(`${baseUrl}/profiles/me`);
    assert.equal(unauth.status, 401);
  } finally {
    server.close();
  }
});

test('jobs-service enforces Bearer auth on mutations and serves /health, /ready, and /categories', async () => {
  const mockPublic = {
    from(table: string) {
      if (table === 'categories') {
        return {
          select() {
            return {
              eq() {
                return {
                  order() {
                    return Promise.resolve({
                      data: [{ id: 'c-1', name: 'Web Dev', slug: 'web-dev', is_active: true }],
                      error: null,
                    });
                  },
                };
              },
              limit() {
                return Promise.resolve({ data: [{ id: 'c-1' }], error: null });
              },
            };
          },
        };
      }
      return {
        select() {
          return {
            eq() {
              return Promise.resolve({ data: [{ category_id: 'c-1' }], error: null });
            },
          };
        },
      };
    },
  };

  const handler = createJobsHandler({
    getPublicClient: () => mockPublic as never,
    verifyBearer: async (authHeader) => {
      if (!authHeader) return { ok: false, status: 401, error: 'Missing token' };
      return { ok: true, context: { userId: 'u-1', email: 'u1@test.local', accessToken: 'tok', supabase: mockPublic as never } };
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

    const catRes = await fetch(`${baseUrl}/categories`);
    assert.equal(catRes.status, 200);
    const catBody = (await catRes.json()) as { categories: Array<{ jobCount: number }> };
    assert.equal(catBody.categories[0].jobCount, 1);

    assert.equal((await fetch(`${baseUrl}/jobs`, { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await fetch(`${baseUrl}/saved-jobs`)).status, 401);
  } finally {
    server.close();
  }
});
