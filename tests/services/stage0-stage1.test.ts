import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { ServiceHttpClient } from '../../packages/service-client/src/index.ts';
import { verifyBearerUser } from '../../packages/supabase-kit/src/index.ts';
import { createNotificationsHandler } from '../../services/notifications-service/src/server.ts';

test('ServiceHttpClient degrades gracefully when downstream service is unreachable', async () => {
  const client = new ServiceHttpClient({
    baseUrl: 'http://127.0.0.1:59999',
    timeoutMs: 300,
    serviceToken: 'test-secret',
    serviceName: 'test-caller',
  });

  const res = await client.requestJsonSafe('/internal/notifications', {
    method: 'POST',
    body: { hello: 'world' },
  });

  assert.equal(res.ok, false);
  assert.equal(res.degraded, true);
  assert.equal(res.status, 503);
});

test('verifyBearerUser rejects missing Authorization header with 401', async () => {
  const res = await verifyBearerUser(undefined, {
    NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321',
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'test-key',
  });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.status, 401);
  }
});

test('notifications-service handler enforces auth, validates payloads, and handles idempotency', async () => {
  let emailDispatched = 0;
  const mockAdmin = {
    from() {
      return {
        insert(payload: Record<string, unknown>) {
          return {
            select() {
              return {
                async single() {
                  if (payload.idempotency_key === 'dup-key') {
                    return { data: null, error: { code: '23505', message: 'duplicate' } };
                  }
                  return { data: { id: 'notif-123' }, error: null };
                },
              };
            },
          };
        },
      };
    },
  };

  const handler = createNotificationsHandler({
    env: { INTERNAL_SERVICE_SECRET: 'internal-secret-32-chars-minimum' },
    getAdminClient: () => mockAdmin as never,
    dispatchEmail: async () => {
      emailDispatched++;
    },
  });

  const server = createServer((req, res) => {
    void handler(req, res);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = (await healthRes.json()) as { status: string; service: string };
    assert.equal(healthBody.status, 'ok');
    assert.equal(healthBody.service, 'notifications-service');

    const unauthRes = await fetch(`${baseUrl}/internal/notifications`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(unauthRes.status, 401);

    const invalidRes = await fetch(`${baseUrl}/internal/notifications`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Token': 'internal-secret-32-chars-minimum',
      },
      body: JSON.stringify({ userId: 'not-a-uuid' }),
    });
    assert.equal(invalidRes.status, 400);

    const createRes = await fetch(`${baseUrl}/internal/notifications`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Token': 'internal-secret-32-chars-minimum',
      },
      body: JSON.stringify({
        userId: '11111111-1111-4111-8111-111111111111',
        type: 'system',
        title: 'Test Title',
        message: 'Test Message',
      }),
    });
    assert.equal(createRes.status, 201);
    const createdBody = (await createRes.json()) as { success: boolean; id: string };
    assert.equal(createdBody.success, true);
    assert.equal(createdBody.id, 'notif-123');
    assert.equal(emailDispatched, 1);

    const dupRes = await fetch(`${baseUrl}/internal/notifications`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Token': 'internal-secret-32-chars-minimum',
      },
      body: JSON.stringify({
        userId: '11111111-1111-4111-8111-111111111111',
        type: 'system',
        title: 'Test Title',
        message: 'Test Message',
        idempotencyKey: 'dup-key',
      }),
    });
    assert.equal(dupRes.status, 200);
    const dupBody = (await dupRes.json()) as { success: boolean; deduplicated?: boolean };
    assert.equal(dupBody.success, true);
    assert.equal(dupBody.deduplicated, true);
  } finally {
    server.close();
  }
});
