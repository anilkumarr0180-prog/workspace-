import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createMessagingHandler } from '../../services/messaging-service/src/server.ts';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const OUTSIDER = '99999999-9999-4999-8999-999999999999';
const CONV_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONTRACT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROPOSAL_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const JOB_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const MSG_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const CALL_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

test('messaging-service enforces auth, internal tokens, RLS, calls, attachments, and meetings', async () => {
  let actorId = USER_A;
  const insertedMessages: Array<Record<string, unknown>> = [];
  const notificationsSent: Array<Record<string, unknown>> = [];
  const emailsQueued: Array<Record<string, unknown>> = [];
  const proposalsAdvanced: string[] = [];
  let callStatus = 'ringing';
  let activeCallExists = false;

  const mockUserClient = {
    from(table: string) {
      if (table === 'conversation_participants') {
        return {
          select: () => ({
            eq: (_c: string, val: string) => {
              if (val === actorId) {
                return Promise.resolve({
                  data: [{ conversation_id: CONV_ID, last_read_at: '2026-12-01T00:00:00.000Z' }],
                  error: null,
                });
              }
              return {
                eq: (_c2: string, userVal: string) => ({
                  maybeSingle: async () => ({
                    data: userVal === USER_A || userVal === USER_B ? { id: 'cp-1' } : null,
                    error: null,
                  }),
                }),
              };
            },
          }),
          update: () => ({
            eq: () => ({
              eq: async () => ({ error: null }),
            }),
          }),
        };
      }

      if (table === 'messages') {
        return {
          select: () => ({
            in: () => ({
              neq: () => ({
                gt: () => ({
                  is: async () => ({
                    data: [{ conversation_id: CONV_ID, created_at: '2026-12-10T00:00:00.000Z' }],
                    error: null,
                  }),
                }),
              }),
            }),
            eq: (_c: string, val: string) => ({
              eq: () => ({
                order: () => ({
                  limit: async () => ({ data: [], error: null }),
                }),
                is: () => ({
                  maybeSingle: async () => ({
                    data: val === CONV_ID ? { id: MSG_ID, deleted_at: null } : null,
                    error: null,
                  }),
                }),
              }),
              maybeSingle: async () => ({
                data: {
                  id: MSG_ID,
                  conversation_id: CONV_ID,
                  sender_id: USER_A,
                  content: 'Original',
                  message_type: 'text',
                  created_at: new Date().toISOString(),
                  updated_at: new Date().toISOString(),
                  edited_at: null,
                  deleted_at: null,
                },
                error: null,
              }),
            }),
          }),
          insert: (row: Record<string, unknown>) => {
            insertedMessages.push(row);
            return {
              select: () => ({
                single: async () => ({
                  data: {
                    id: MSG_ID,
                    conversation_id: row.conversation_id,
                    sender_id: row.sender_id,
                    content: row.content,
                    message_type: row.message_type || 'text',
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString(),
                  },
                  error: null,
                }),
              }),
            };
          },
          update: (vals: Record<string, unknown>) => ({
            eq: () => ({
              eq: () => ({
                select: () => ({
                  single: async () => ({
                    data: {
                      id: MSG_ID,
                      content: vals.content,
                      edited_at: vals.edited_at,
                      deleted_at: vals.deleted_at,
                      updated_at: new Date().toISOString(),
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          }),
        };
      }

      if (table === 'profiles' || table === 'public_profiles') {
        return {
          select: () => ({
            in: async () => ({
              data: [{ id: actorId, full_name: 'Alice', avatar_url: null, username: 'alice' }],
              error: null,
            }),
          }),
        };
      }

      if (table === 'conversations') {
        return {
          update: () => ({
            eq: async () => ({ error: null }),
          }),
        };
      }

      return {};
    },
  };

  const mockAdminClient = {
    auth: {
      admin: {
        getUserById: async (uid: string) => ({
          data: { user: { id: uid, email: `${uid.slice(0, 4)}@example.com`, user_metadata: {} } },
        }),
      },
    },
    rpc: async (name: string) => {
      if (name === 'create_or_get_contract_conversation') {
        return { data: CONV_ID, error: null };
      }
      return { data: null, error: null };
    },
    storage: {
      from: () => ({
        createSignedUrl: async (path: string) => ({
          data: { signedUrl: `https://storage.local/${path}?token=signed` },
          error: null,
        }),
      }),
    },
    from(table: string) {
      if (table === 'conversations') {
        return {
          select: () => ({
            limit: async () => ({ data: [{ id: CONV_ID }], error: null }),
          }),
        };
      }
      if (table === 'messages') {
        return {
          insert: (row: Record<string, unknown>) => {
            insertedMessages.push(row);
            return {
              select: () => ({
                single: async () => ({
                  data: {
                    id: MSG_ID,
                    conversation_id: row.conversation_id,
                    sender_id: row.sender_id,
                    content: row.content,
                    message_type: row.message_type,
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString(),
                  },
                  error: null,
                }),
              }),
            };
          },
        };
      }
      if (table === 'conversation_participants') {
        return {
          select: () => ({
            eq: async () => ({
              data: [
                { user_id: USER_A, profiles: { id: USER_A, full_name: 'Alice', avatar_url: null } },
                { user_id: USER_B, profiles: { id: USER_B, full_name: 'Bob', avatar_url: null } },
              ],
              error: null,
            }),
          }),
        };
      }
      if (table === 'call_sessions') {
        return {
          update: (vals: { status?: string }) => ({
            eq: () => ({
              lt: () => ({
                or: async () => ({ error: null }),
              }),
              eq: async () => {
                if (vals.status) callStatus = vals.status;
                return { error: null };
              },
              in: () => ({
                select: () => ({
                  maybeSingle: async () => {
                    if (vals.status) callStatus = vals.status;
                    return { data: { id: CALL_ID, status: callStatus }, error: null };
                  },
                }),
              }),
            }),
          }),
          select: () => ({
            in: () => ({
              or: () => ({
                limit: async () => ({
                  data: activeCallExists ? [{ id: CALL_ID }] : [],
                  error: null,
                }),
              }),
            }),
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  id: CALL_ID,
                  conversation_id: CONV_ID,
                  caller_id: USER_A,
                  callee_id: USER_B,
                  call_type: 'video',
                  status: callStatus,
                  started_at: new Date().toISOString(),
                  answered_at: callStatus === 'active' ? new Date().toISOString() : null,
                },
                error: null,
              }),
            }),
          }),
          insert: () => ({
            select: () => ({
              single: async () => ({
                data: {
                  id: CALL_ID,
                  conversation_id: CONV_ID,
                  caller_id: USER_A,
                  callee_id: USER_B,
                  call_type: 'video',
                  status: 'ringing',
                  started_at: new Date().toISOString(),
                },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'proposals') {
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: { id: PROPOSAL_ID, job_id: JOB_ID, freelancer_id: USER_B, status: 'submitted' },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'jobs') {
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: { id: JOB_ID, client_id: USER_A, company_id: null, title: 'Build API' },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'profiles' || table === 'public_profiles') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { full_name: 'Test User' }, error: null }),
            }),
          }),
        };
      }
      return {};
    },
  };

  const handler = createMessagingHandler({
    env: { INTERNAL_SERVICE_SECRET: 'internal_secret_123' },
    getAdminClient: () => mockAdminClient as never,
    verifyBearer: async (authHeader) => {
      if (authHeader !== 'Bearer valid') {
        return { ok: false, status: 401, error: 'Missing or invalid token' };
      }
      return {
        ok: true,
        context: {
          userId: actorId,
          email: 'user@example.com',
          accessToken: 'valid',
          supabase: mockUserClient as never,
        },
      };
    },
    notify: async (payload) => {
      notificationsSent.push(payload);
    },
    advanceProposalToInterviewing: async (pid) => {
      proposalsAdvanced.push(pid);
    },
    queueEmail: async (payload) => {
      emailsQueued.push(payload);
    },
  });

  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Health & Ready
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const readyRes = await fetch(`${baseUrl}/ready`);
    assert.equal(readyRes.status, 200);

    // 2. Unauthenticated user route -> 401
    const unauthRes = await fetch(`${baseUrl}/messages`);
    assert.equal(unauthRes.status, 401);

    // 3. Internal system-message auth & creation
    const badInternal = await fetch(`${baseUrl}/internal/system-message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-internal-service-token': 'wrong' },
      body: JSON.stringify({ contractId: CONTRACT_ID, content: 'Milestone funded' }),
    });
    assert.equal(badInternal.status, 401);

    const okInternal = await fetch(`${baseUrl}/internal/system-message`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-service-token': 'internal_secret_123',
      },
      body: JSON.stringify({ contractId: CONTRACT_ID, content: 'Milestone funded', senderId: USER_A }),
    });
    assert.equal(okInternal.status, 200);
    assert.equal(insertedMessages.at(-1)?.message_type, 'system');

    // 4. Unread count
    const authHeaders = { Authorization: 'Bearer valid', 'Content-Type': 'application/json' };
    const unreadRes = await fetch(`${baseUrl}/messages?unreadCount=true`, { headers: authHeaders });
    assert.equal(unreadRes.status, 200);
    const unreadJson = (await unreadRes.json()) as { count: number };
    assert.equal(unreadJson.count, 1);

    // 5. Send message ignores spoofed senderId and uses authenticated actorId
    actorId = USER_A;
    const sendRes = await fetch(`${baseUrl}/messages/${CONV_ID}`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ content: 'Hello Bob', senderId: OUTSIDER }),
    });
    assert.equal(sendRes.status, 201);
    assert.equal(insertedMessages.at(-1)?.sender_id, USER_A);

    // 6. Edit message by non-author -> 403
    actorId = USER_B;
    const editForbidden = await fetch(`${baseUrl}/messages/${CONV_ID}/${MSG_ID}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ content: 'Tampered' }),
    });
    assert.equal(editForbidden.status, 403);

    // 7. Attachment URL authorization
    actorId = OUTSIDER;
    const attachForbidden = await fetch(
      `${baseUrl}/messages/${CONV_ID}/attachments/url?path=${encodeURIComponent(`${CONV_ID}/file.pdf`)}`,
      { headers: authHeaders }
    );
    assert.equal(attachForbidden.status, 403);

    actorId = USER_A;
    const attachOk = await fetch(
      `${baseUrl}/messages/${CONV_ID}/attachments/url?path=${encodeURIComponent(`${CONV_ID}/file.pdf`)}`,
      { headers: authHeaders }
    );
    assert.equal(attachOk.status, 200);
    const attachJson = (await attachOk.json()) as { url?: string };
    assert.ok(attachJson.url?.includes('token=signed'));

    // 8. Calls: start -> answer -> end
    actorId = OUTSIDER;
    const callForbidden = await fetch(`${baseUrl}/calls/start`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ conversationId: CONV_ID, callType: 'video' }),
    });
    assert.equal(callForbidden.status, 403);

    actorId = USER_A;
    const callStart = await fetch(`${baseUrl}/calls/start`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ conversationId: CONV_ID, callType: 'video' }),
    });
    assert.equal(callStart.status, 201);
    assert.equal(notificationsSent.at(-1)?.type, 'call_incoming');

    // Concurrency check -> 409
    activeCallExists = true;
    const callBusy = await fetch(`${baseUrl}/calls/start`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ conversationId: CONV_ID, callType: 'video' }),
    });
    assert.equal(callBusy.status, 409);
    activeCallExists = false;

    // Answer as callee (USER_B)
    actorId = USER_B;
    const callAnswer = await fetch(`${baseUrl}/calls/${CALL_ID}/answer`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(callAnswer.status, 200);

    // End call
    const callEnd = await fetch(`${baseUrl}/calls/${CALL_ID}/end`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ reason: 'hangup' }),
    });
    assert.equal(callEnd.status, 200);

    // 9. Meetings: unauthorized vs authorized
    actorId = OUTSIDER;
    const meetingForbidden = await fetch(`${baseUrl}/meetings/schedule`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ proposalId: PROPOSAL_ID, date: '2026-12-20', time: '14:00' }),
    });
    assert.equal(meetingForbidden.status, 403);

    actorId = USER_A;
    const meetingOk = await fetch(`${baseUrl}/meetings/schedule`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        proposalId: PROPOSAL_ID,
        date: '2026-12-20',
        time: '14:00',
        conversationId: CONV_ID,
      }),
    });
    assert.equal(meetingOk.status, 200);
    assert.deepEqual(proposalsAdvanced, [PROPOSAL_ID]);
    assert.equal(emailsQueued.length, 2);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});
