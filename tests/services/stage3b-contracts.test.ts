import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createContractsHandler } from '../../services/contracts-service/src/server.ts';

const VALID_CONTRACT_ID = '11111111-1111-4111-8111-111111111111';
const VALID_MILESTONE_ID = '22222222-2222-4222-8222-222222222222';
const VALID_USER_ID = '33333333-3333-4333-8333-333333333333';

test('contracts-service enforces auth, RLS boundaries, and milestone lifecycle with notification isolation', async () => {
  const mockSupabase = {
    from(table: string) {
      if (table === 'contracts') {
        return {
          select() {
            return {
              limit() {
                return Promise.resolve({ data: [{ id: VALID_CONTRACT_ID }], error: null });
              },
              eq() {
                return {
                  maybeSingle() {
                    return Promise.resolve({
                      data: {
                        id: VALID_CONTRACT_ID,
                        proposal_id: null,
                        job_id: null,
                        client_id: VALID_USER_ID,
                        company_id: null,
                        freelancer_id: '44444444-4444-4444-8444-444444444444',
                        contract_type: 'fixed',
                        title: 'Website Build',
                        hourly_rate: null,
                        fixed_price: 1000,
                        weekly_hour_limit: null,
                        allow_manual_time: false,
                        status: 'active',
                        created_at: '2026-12-15T00:00:00.000Z',
                        updated_at: '2026-12-15T00:00:00.000Z',
                      },
                      error: null,
                    });
                  },
                };
              },
              order() {
                return Promise.resolve({ data: [], error: null });
              },
            };
          },
        };
      }
      if (table === 'contract_milestones') {
        return {
          select() {
            return {
              eq() {
                return {
                  order() {
                    return Promise.resolve({ data: [], error: null });
                  },
                  neq() {
                    return Promise.resolve({ data: [{ amount: 200, status: 'funded' }], error: null });
                  },
                  maybeSingle() {
                    return Promise.resolve({
                      data: {
                        id: VALID_MILESTONE_ID,
                        contract_id: VALID_CONTRACT_ID,
                        client_id: VALID_USER_ID,
                        title: 'Milestone 1',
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
            in() {
              return Promise.resolve({ data: [], error: null });
            },
            eq() {
              return {
                order() {
                  return Promise.resolve({ data: [], error: null });
                },
              };
            },
          };
        },
      };
    },
    async rpc(fnName: string) {
      if (fnName === 'create_milestone') {
        return {
          data: {
            id: VALID_MILESTONE_ID,
            contract_id: VALID_CONTRACT_ID,
            client_id: VALID_USER_ID,
            freelancer_id: '44444444-4444-4444-8444-444444444444',
            title: 'Phase 1',
            description: 'Initial build',
            amount: 500,
            currency: 'USD',
            sequence_order: 1,
            due_date: null,
            status: 'planned',
            created_at: '2026-12-15T00:00:00.000Z',
            updated_at: '2026-12-15T00:00:00.000Z',
          },
          error: null,
        };
      }
      if (fnName === 'start_milestone_work') {
        return {
          data: {
            id: VALID_MILESTONE_ID,
            contract_id: VALID_CONTRACT_ID,
            client_id: VALID_USER_ID,
            freelancer_id: '44444444-4444-4444-8444-444444444444',
            title: 'Phase 1',
            description: 'Initial build',
            amount: 500,
            currency: 'USD',
            sequence_order: 1,
            status: 'in_progress',
            created_at: '2026-12-15T00:00:00.000Z',
            updated_at: '2026-12-15T00:00:00.000Z',
          },
          error: null,
        };
      }
      if (fnName === 'submit_milestone_delivery') {
        return {
          data: {
            id: '55555555-5555-4555-8555-555555555555',
            milestone_id: VALID_MILESTONE_ID,
            freelancer_id: '44444444-4444-4444-8444-444444444444',
            delivery_notes: 'Completed work',
            attachments: [],
            submitted_at: '2026-12-15T00:00:00.000Z',
            review_status: 'pending',
            version: 1,
            created_at: '2026-12-15T00:00:00.000Z',
          },
          error: null,
        };
      }
      if (fnName === 'request_milestone_revision') {
        return {
          data: {
            id: VALID_MILESTONE_ID,
            contract_id: VALID_CONTRACT_ID,
            client_id: VALID_USER_ID,
            freelancer_id: '44444444-4444-4444-8444-444444444444',
            title: 'Phase 1',
            description: 'Initial build',
            amount: 500,
            currency: 'USD',
            sequence_order: 1,
            status: 'in_progress',
            created_at: '2026-12-15T00:00:00.000Z',
            updated_at: '2026-12-15T00:00:00.000Z',
          },
          error: null,
        };
      }
      return { data: null, error: { message: 'Unknown RPC' } };
    },
  };

  const handler = createContractsHandler({
    getPublicClient: () => mockSupabase as never,
    verifyBearer: async (authHeader) => {
      if (!authHeader) return { ok: false, status: 401, error: 'Missing Bearer token' };
      return {
        ok: true,
        context: {
          userId: VALID_USER_ID,
          email: 'client@test.local',
          accessToken: 'tok',
          supabase: mockSupabase as never,
        },
      };
    },
    notify: async () => {
      throw new Error('Notifications down');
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
    assert.equal((await fetch(`${baseUrl}/contracts`)).status, 401);

    const authHeaders = { Authorization: 'Bearer valid', 'Content-Type': 'application/json' };
    assert.equal((await fetch(`${baseUrl}/contracts/${VALID_CONTRACT_ID}`, { headers: authHeaders })).status, 200);
    assert.equal((await fetch(`${baseUrl}/contracts/${VALID_CONTRACT_ID}/milestones`, { headers: authHeaders })).status, 200);

    const createRes = await fetch(`${baseUrl}/contracts/${VALID_CONTRACT_ID}/milestones`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Phase 1', amount: 500 }),
    });
    assert.equal(createRes.status, 201);

    const startRes = await fetch(`${baseUrl}/milestones/${VALID_MILESTONE_ID}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ action: 'start_work' }),
    });
    assert.equal(startRes.status, 200);

    const cancelRejected = await fetch(`${baseUrl}/milestones/${VALID_MILESTONE_ID}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ action: 'cancel' }),
    });
    assert.equal(cancelRejected.status, 400);

    const deliveryRes = await fetch(`${baseUrl}/milestones/${VALID_MILESTONE_ID}/deliveries`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ deliveryNotes: 'Completed all deliverables' }),
    });
    assert.equal(deliveryRes.status, 201);

    const revRes = await fetch(`${baseUrl}/milestones/${VALID_MILESTONE_ID}/revision`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ feedback: 'Please adjust header spacing' }),
    });
    assert.equal(revRes.status, 200);
  } finally {
    server.close();
  }
});
