import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createContractsHandler } from '../../services/contracts-service/src/server.ts';

const VALID_CONTRACT_ID = '11111111-1111-4111-8111-111111111111';
const VALID_MILESTONE_ID = '22222222-2222-4222-8222-222222222222';
const VALID_CLIENT_ID = '33333333-3333-4333-8333-333333333333';
const VALID_FREELANCER_ID = '44444444-4444-4444-8444-444444444444';

test('Stage 3C: delivery and revision emit exactly one contract system message and fail gracefully', async () => {
  const emittedMessages: Array<{ contractId: string; senderId: string; content: string }> = [];
  let shouldThrowMessage = false;

  const mockSupabase = {
    from(table: string) {
      if (table === 'contracts') {
        return {
          select() {
            return {
              eq() {
                return {
                  maybeSingle() {
                    return Promise.resolve({
                      data: {
                        id: VALID_CONTRACT_ID,
                        contract_type: 'fixed',
                        fixed_price: 1000,
                        status: 'active',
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
      if (table === 'contract_milestones') {
        return {
          select() {
            return {
              eq() {
                return {
                  neq() {
                    return Promise.resolve({ data: [{ amount: 800, status: 'funded' }], error: null });
                  },
                  maybeSingle() {
                    return Promise.resolve({
                      data: {
                        id: VALID_MILESTONE_ID,
                        contract_id: VALID_CONTRACT_ID,
                        client_id: VALID_CLIENT_ID,
                        title: 'Alpha Build',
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
      return { select: () => ({}) };
    },
    async rpc(fnName: string) {
      if (fnName === 'create_milestone') {
        return {
          data: {
            id: VALID_MILESTONE_ID,
            contract_id: VALID_CONTRACT_ID,
            client_id: VALID_CLIENT_ID,
            freelancer_id: VALID_FREELANCER_ID,
            title: 'Within Budget',
            description: '',
            amount: 150,
            currency: 'USD',
            sequence_order: 2,
            status: 'planned',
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
            freelancer_id: VALID_FREELANCER_ID,
            delivery_notes: 'Ready for review',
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
            client_id: VALID_CLIENT_ID,
            freelancer_id: VALID_FREELANCER_ID,
            title: 'Alpha Build',
            description: '',
            amount: 800,
            currency: 'USD',
            sequence_order: 1,
            status: 'in_progress',
            created_at: '2026-12-15T00:00:00.000Z',
            updated_at: '2026-12-15T00:00:01.000Z',
          },
          error: null,
        };
      }
      return { data: null, error: { message: 'Unknown RPC' } };
    },
  };

  const handler = createContractsHandler({
    getPublicClient: () => mockSupabase as never,
    verifyBearer: async () => ({
      ok: true,
      context: {
        userId: VALID_FREELANCER_ID,
        email: 'user@test.local',
        accessToken: 'tok',
        supabase: mockSupabase as never,
      },
    }),
    notify: async () => {
      throw new Error('Notifications down');
    },
    sendSystemMessage: async (msg) => {
      if (shouldThrowMessage) {
        throw new Error('Messaging unavailable');
      }
      emittedMessages.push(msg);
    },
  });

  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const headers = { Authorization: 'Bearer valid', 'Content-Type': 'application/json' };

  try {
    // 1. Delivery emits 1 system message
    const delRes = await fetch(`${baseUrl}/milestones/${VALID_MILESTONE_ID}/deliveries`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ deliveryNotes: 'Ready for review' }),
    });
    assert.equal(delRes.status, 201);
    assert.equal(emittedMessages.length, 1);
    assert.equal(emittedMessages[0].contractId, VALID_CONTRACT_ID);
    assert.equal(emittedMessages[0].senderId, VALID_FREELANCER_ID);
    assert.ok(emittedMessages[0].content.includes('Work Submitted for Milestone "Alpha Build"'));

    // 2. Revision emits 1 system message
    const revRes = await fetch(`${baseUrl}/milestones/${VALID_MILESTONE_ID}/revision`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ feedback: 'Please update spacing' }),
    });
    assert.equal(revRes.status, 200);
    assert.equal(emittedMessages.length, 2);
    assert.ok(emittedMessages[1].content.includes('Revision Requested for Milestone "Alpha Build"'));

    // 3. Message failure does not roll back delivery or duplicate messages
    shouldThrowMessage = true;
    const delFailMsgRes = await fetch(`${baseUrl}/milestones/${VALID_MILESTONE_ID}/deliveries`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ deliveryNotes: 'Second delivery' }),
    });
    assert.equal(delFailMsgRes.status, 201);
    assert.equal(emittedMessages.length, 2);

    // 4. Budget within limits succeeds (800 + 150 <= 1000)
    const okMilestone = await fetch(`${baseUrl}/contracts/${VALID_CONTRACT_ID}/milestones`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Within Budget', amount: 150 }),
    });
    assert.equal(okMilestone.status, 201);

    // 5. Budget above limits without expandContractBudget fails with 400 BUDGET_EXCEEDED
    const overBudget = await fetch(`${baseUrl}/contracts/${VALID_CONTRACT_ID}/milestones`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Over Budget', amount: 300 }),
    });
    assert.equal(overBudget.status, 400);
    const overBody = (await overBudget.json()) as { code: string };
    assert.equal(overBody.code, 'BUDGET_EXCEEDED');

    // 6. expandContractBudget: true on contracts-service fails closed (403) without service-role bypass
    const expandDirect = await fetch(`${baseUrl}/contracts/${VALID_CONTRACT_ID}/milestones`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Expand Budget', amount: 300, expandContractBudget: true }),
    });
    assert.equal(expandDirect.status, 403);
    const expandBody = (await expandDirect.json()) as { code: string };
    assert.equal(expandBody.code, 'PRIVILEGED_BUDGET_EXPANSION_REQUIRED');
  } finally {
    server.close();
  }
});
