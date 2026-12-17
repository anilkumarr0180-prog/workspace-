import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  listMyConversationsWithClient,
  getConversationMessagesWithClient,
  startOrGetConversationWithClient,
  sendMessageWithClient,
  markConversationReadWithClient,
  editMessageWithClient,
  deleteMessageWithClient,
} from '../../lib/domain/messaging-management.ts';
import {
  scheduleMeetingWithClient,
  getMeetingDetailsWithClient,
  getUpcomingMeetingsWithClient,
} from '../../lib/domain/meeting-management.ts';
import {
  computeCanonicalPayloadHash,
  createSignedConfirmationToken,
  verifyAndConsumeConfirmationToken,
  InMemoryConsumedTokenStore,
} from '../../lib/domain/confirmation.ts';
import { createWebMcpHandler } from '../../lib/mcp/web-handler.ts';
import type { McpServerConfig } from '../../services/mcp-server/src/config.ts';

interface StoredConversation {
  id: string;
  created_by: string;
  job_id: string | null;
  proposal_id: string | null;
  contract_id: string | null;
  title: string | null;
  last_message_at: string | null;
  created_at: string;
  updated_at: string;
}

interface StoredParticipant {
  id: string;
  conversation_id: string;
  user_id: string;
  last_read_at: string;
}

interface StoredMessage {
  id: string;
  conversation_id: string;
  sender_id: string;
  content: string;
  message_type: string;
  created_at: string;
  updated_at: string;
  edited_at: string | null;
  deleted_at: string | null;
}

interface StoredNotification {
  id: string;
  user_id: string;
  type: string;
  title: string;
  message: string;
  link: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

class InMemoryMessagingDb {
  jobs: Array<{ id: string; client_id: string; company_id: string | null; title: string }> = [];
  proposals: Array<{ id: string; job_id: string; freelancer_id: string; status: string }> = [];
  contracts: Array<{ id: string; job_id: string; client_id: string; freelancer_id: string }> = [];
  conversations: StoredConversation[] = [];
  participants: StoredParticipant[] = [];
  messages: StoredMessage[] = [];
  notifications: StoredNotification[] = [];
  profiles: Array<{ id: string; username: string; full_name: string }> = [];
  private seq = 1;

  nextUuid(prefix: string) {
    const hex = String(this.seq++).padStart(12, '0');
    return `${prefix}-0000-4000-8000-${hex}`;
  }

  asUser(userId: string): SupabaseClient {

    const makeQuery = (table: string) => {
      const filters: Array<{ op: 'eq' | 'in' | 'lt'; col: string; val: unknown }> = [];
      let orderCol: string | null = null;
      let orderAsc = true;
      let limitVal: number | null = null;
      let pendingInsert: Record<string, unknown> | null = null;
      let pendingUpdate: Record<string, unknown> | null = null;

      const applyFilters = <T extends Record<string, unknown>>(rows: T[]): T[] => {
        let out = [...rows];
        for (const f of filters) {
          if (f.op === 'eq') {
            out = out.filter((r) => r[f.col] === f.val);
          } else if (f.op === 'in') {
            const set = new Set(f.val as unknown[]);
            out = out.filter((r) => set.has(r[f.col]));
          } else if (f.op === 'lt') {
            out = out.filter((r) => String(r[f.col] ?? '') < String(f.val));
          }
        }
        if (orderCol) {
          out.sort((a, b) => {
            const av = String(a[orderCol!] ?? '');
            const bv = String(b[orderCol!] ?? '');
            return orderAsc ? av.localeCompare(bv) : bv.localeCompare(av);
          });
        }
        if (limitVal !== null) {
          out = out.slice(0, limitVal);
        }
        return out;
      };

      const execute = async () => {
        const now = new Date().toISOString();

        if (pendingInsert) {
          if (table === 'messages') {
            const isParticipant = this.participants.some(
              (p) => p.conversation_id === pendingInsert!.conversation_id && p.user_id === userId
            );
            if (!isParticipant || pendingInsert.sender_id !== userId) {
              return { data: [], error: { message: 'RLS violation', code: '42501' } };
            }
            const msg: StoredMessage = {
              id: this.nextUuid('dddddddd'),
              conversation_id: String(pendingInsert.conversation_id),
              sender_id: userId,
              content: String(pendingInsert.content),
              message_type: String(pendingInsert.message_type || 'text'),
              created_at: now,
              updated_at: now,
              edited_at: null,
              deleted_at: null,
            };
            this.messages.push(msg);
            const conv = this.conversations.find((c) => c.id === msg.conversation_id);
            if (conv) {
              conv.last_message_at = now;
              conv.updated_at = now;
            }
            return { data: [msg], error: null };
          }
        }

        if (pendingUpdate) {
          if (table === 'messages') {
            const matched = applyFilters(
              this.messages.filter((m) =>
                this.participants.some(
                  (p) => p.conversation_id === m.conversation_id && p.user_id === userId
                )
              ) as unknown as Record<string, unknown>[]
            ) as unknown as StoredMessage[];

            for (const m of matched) {
              if (m.sender_id !== userId) {
                return { data: [], error: { message: 'RLS violation', code: '42501' } };
              }
              Object.assign(m, pendingUpdate, { updated_at: now });
            }
            return { data: matched, error: null };
          }

          if (table === 'proposals') {
            const matched = applyFilters(
              this.proposals as unknown as Record<string, unknown>[]
            ) as unknown as Array<{ id: string; status: string }>;
            for (const p of matched) {
              Object.assign(p, pendingUpdate);
            }
            return { data: matched, error: null };
          }
        }

        let source: Record<string, unknown>[] = [];
        if (table === 'conversation_participants') {
          source = this.participants.filter((p) =>
            this.participants.some(
              (mine) => mine.conversation_id === p.conversation_id && mine.user_id === userId
            )
          ) as unknown as Record<string, unknown>[];
        } else if (table === 'messages') {
          source = this.messages.filter((m) =>
            this.participants.some(
              (p) => p.conversation_id === m.conversation_id && p.user_id === userId
            )
          ) as unknown as Record<string, unknown>[];
        } else if (table === 'proposals') {
          source = this.proposals.filter((p) => {
            if (p.freelancer_id === userId) return true;
            const job = this.jobs.find((j) => j.id === p.job_id);
            return job?.client_id === userId;
          }) as unknown as Record<string, unknown>[];
        } else if (table === 'jobs') {
          source = this.jobs as unknown as Record<string, unknown>[];
        } else if (table === 'notifications') {
          source = this.notifications.filter(
            (n) => n.user_id === userId
          ) as unknown as Record<string, unknown>[];
        } else if (table === 'public_profiles') {
          source = this.profiles.map((p) => ({
            id: p.id,
            username: p.username,
            full_name: p.full_name,
            avatar_url: null,
            bio: null,
            title: 'Member',
            hourly_rate: 80,
            rating: 5,
            review_count: 3,
            created_at: now,
            payment_verified: true,
            spend_tier: null,
            earnings_tier: null,
          }));
        } else if (table === 'company_members' || table === 'mcp_grant_revocations') {
          source = [];
        }

        return { data: applyFilters(source), error: null };
      };

      const builder: Record<string, unknown> = {
        select: () => builder,
        insert: (payload: Record<string, unknown>) => {
          pendingInsert = payload;
          return builder;
        },
        update: (payload: Record<string, unknown>) => {
          pendingUpdate = payload;
          return builder;
        },
        eq: (col: string, val: unknown) => {
          filters.push({ op: 'eq', col, val });
          return builder;
        },
        in: (col: string, val: unknown[]) => {
          filters.push({ op: 'in', col, val });
          return builder;
        },
        lt: (col: string, val: unknown) => {
          filters.push({ op: 'lt', col, val });
          return builder;
        },
        order: (col: string, opts?: { ascending?: boolean }) => {
          orderCol = col;
          orderAsc = opts?.ascending ?? true;
          return builder;
        },
        limit: (n: number) => {
          limitVal = n;
          return builder;
        },
        maybeSingle: async () => {
          const res = await execute();
          return { data: res.data[0] ?? null, error: res.error };
        },
        single: async () => {
          const res = await execute();
          return { data: res.data[0] ?? null, error: res.error };
        },
        then: (resolve: (val: unknown) => void) => {
          execute().then(resolve);
        },
      };

      return builder;
    };

    return {
      auth: {
        getUser: async () => ({
          data: { user: { id: userId, email: `${userId}@example.com` } },
          error: null,
        }),
      },
      from: (table: string) => makeQuery(table),
      rpc: async (fn: string, args: Record<string, unknown>) => {
        const now = new Date().toISOString();

        if (fn === 'create_or_get_proposal_conversation') {
          const prop = this.proposals.find((p) => p.id === args.p_proposal_id);
          if (!prop) return { data: null, error: { message: 'Proposal not found', code: 'P0002' } };
          const job = this.jobs.find((j) => j.id === prop.job_id);
          if (!job || (prop.freelancer_id !== userId && job.client_id !== userId)) {
            return { data: null, error: { message: 'Unauthorized', code: '42501' } };
          }
          let conv = this.conversations.find((c) => c.proposal_id === prop.id);
          if (!conv) {
            conv = {
              id: this.nextUuid('eeeeeeee'),
              created_by: userId,
              job_id: job.id,
              proposal_id: prop.id,
              contract_id: null,
              title: job.title,
              last_message_at: now,
              created_at: now,
              updated_at: now,
            };
            this.conversations.push(conv);
            this.participants.push(
              { id: this.nextUuid('ffffffff'), conversation_id: conv.id, user_id: job.client_id, last_read_at: now },
              { id: this.nextUuid('ffffffff'), conversation_id: conv.id, user_id: prop.freelancer_id, last_read_at: now }
            );
          }
          return { data: conv.id, error: null };
        }

        if (fn === 'create_or_get_contract_conversation') {
          const contract = this.contracts.find((c) => c.id === args.p_contract_id);
          if (!contract) return { data: null, error: { message: 'Contract not found', code: 'P0002' } };
          if (contract.client_id !== userId && contract.freelancer_id !== userId) {
            return { data: null, error: { message: 'Unauthorized', code: '42501' } };
          }
          let conv = this.conversations.find((c) => c.contract_id === contract.id);
          if (!conv) {
            conv = {
              id: this.nextUuid('eeeeeeee'),
              created_by: userId,
              job_id: contract.job_id,
              proposal_id: null,
              contract_id: contract.id,
              title: 'Contract Discussion',
              last_message_at: now,
              created_at: now,
              updated_at: now,
            };
            this.conversations.push(conv);
            this.participants.push(
              { id: this.nextUuid('ffffffff'), conversation_id: conv.id, user_id: contract.client_id, last_read_at: now },
              { id: this.nextUuid('ffffffff'), conversation_id: conv.id, user_id: contract.freelancer_id, last_read_at: now }
            );
          }
          return { data: conv.id, error: null };
        }

        if (fn === 'create_or_get_direct_conversation') {
          const recipientId = String(args.p_recipient_id);
          const recipientExists = this.profiles.some((p) => p.id === recipientId);
          if (!recipientExists) {
            return { data: null, error: { message: 'Recipient not found', code: 'P0002' } };
          }
          const conv: StoredConversation = {
            id: this.nextUuid('eeeeeeee'),
            created_by: userId,
            job_id: null,
            proposal_id: null,
            contract_id: null,
            title: String(args.p_title || 'Direct Inquiry'),
            last_message_at: now,
            created_at: now,
            updated_at: now,
          };
          this.conversations.push(conv);
          this.participants.push(
            { id: this.nextUuid('ffffffff'), conversation_id: conv.id, user_id: userId, last_read_at: now },
            { id: this.nextUuid('ffffffff'), conversation_id: conv.id, user_id: recipientId, last_read_at: now }
          );
          return { data: conv.id, error: null };
        }

        if (fn === 'get_inbox_conversations') {
          const limit = Number(args.p_limit || 20);
          const mine = this.conversations
            .filter((c) =>
              this.participants.some((p) => p.conversation_id === c.id && p.user_id === userId)
            )
            .sort((a, b) =>
              String(b.last_message_at ?? '').localeCompare(String(a.last_message_at ?? ''))
            );

          const sliced = mine.slice(0, limit).map((c) => {
            const part = this.participants.find(
              (p) => p.conversation_id === c.id && p.user_id === userId
            );
            const unread = this.messages.filter(
              (m) =>
                m.conversation_id === c.id &&
                m.sender_id !== userId &&
                !m.deleted_at &&
                m.created_at > (part?.last_read_at ?? '')
            ).length;
            return { ...c, unread_count: unread };
          });

          return {
            data: { conversations: sliced, has_more: mine.length > limit },
            error: null,
          };
        }

        if (fn === 'mark_conversation_read') {
          const part = this.participants.find(
            (p) => p.conversation_id === args.p_conversation_id && p.user_id === userId
          );
          if (!part) return { data: null, error: { message: 'Unauthorized', code: '42501' } };
          part.last_read_at = new Date(Date.now() + 1000).toISOString();
          return { data: true, error: null };
        }

        if (fn === 'send_notification') {
          const notif: StoredNotification = {
            id: this.nextUuid('99999999'),
            user_id: String(args.p_user_id),
            type: String(args.p_type),
            title: String(args.p_title),
            message: String(args.p_message),
            link: (args.p_link as string | null) ?? null,
            metadata: (args.p_metadata as Record<string, unknown>) || {},
            created_at: now,
          };
          this.notifications.push(notif);
          return { data: notif.id, error: null };
        }

        return { data: null, error: { message: `Unknown RPC: ${fn}` } };
      },
    } as unknown as SupabaseClient;
  }
}

function seedMessagingDb() {
  const db = new InMemoryMessagingDb();
  const clientId = '11111111-1111-4111-8111-111111111111';
  const freelancerId = '22222222-2222-4222-8222-222222222222';
  const outsiderId = '33333333-3333-4333-8333-333333333333';
  const jobId = '44444444-4444-4444-8444-444444444444';
  const proposalId = '55555555-5555-4555-8555-555555555555';
  const contractId = '66666666-6666-4666-8666-666666666666';

  db.profiles.push(
    { id: clientId, username: 'client_one', full_name: 'Client One' },
    { id: freelancerId, username: 'freelancer_two', full_name: 'Freelancer Two' },
    { id: outsiderId, username: 'outsider_three', full_name: 'Outsider Three' }
  );
  db.jobs.push({ id: jobId, client_id: clientId, company_id: null, title: 'MCP Release 3' });
  db.proposals.push({
    id: proposalId,
    job_id: jobId,
    freelancer_id: freelancerId,
    status: 'submitted',
  });
  db.contracts.push({
    id: contractId,
    job_id: jobId,
    client_id: clientId,
    freelancer_id: freelancerId,
  });

  return { db, clientId, freelancerId, outsiderId, jobId, proposalId, contractId };
}

test('Messaging domain: conversations, messages, unread counts, search, edit, soft-delete, and isolation', async () => {
  const { db, clientId, freelancerId, outsiderId, proposalId, contractId } = seedMessagingDb();
  const clientSb = db.asUser(clientId);
  const freelancerSb = db.asUser(freelancerId);
  const outsiderSb = db.asUser(outsiderId);

  // Outsider cannot start proposal conversation
  const badConv = await startOrGetConversationWithClient(outsiderSb, outsiderId, { proposalId });
  assert.equal(badConv.success, false);
  assert.equal(badConv.code, 'FORBIDDEN');

  // Client starts proposal & contract conversations
  const propConv = await startOrGetConversationWithClient(clientSb, clientId, { proposalId });
  assert.equal(propConv.success, true);
  assert.equal(propConv.conversationType, 'proposal');
  const convId = propConv.conversationId!;

  const contractConv = await startOrGetConversationWithClient(freelancerSb, freelancerId, {
    contractId,
  });
  assert.equal(contractConv.success, true);
  assert.equal(contractConv.conversationType, 'contract');

  // Direct conversation with self rejected
  const selfDirect = await startOrGetConversationWithClient(clientSb, clientId, {
    recipientId: clientId,
  });
  assert.equal(selfDirect.success, false);
  assert.equal(selfDirect.code, 'VALIDATION_ERROR');

  // Empty message rejected
  const emptyMsg = await sendMessageWithClient(clientSb, clientId, {
    conversationId: convId,
    content: '   ',
    messageType: 'text',
  });
  assert.equal(emptyMsg.success, false);
  assert.equal(emptyMsg.code, 'VALIDATION_ERROR');

  // Outsider cannot send message
  const outsiderSend = await sendMessageWithClient(outsiderSb, outsiderId, {
    conversationId: convId,
    content: 'Intruder message',
    messageType: 'text',
  });
  assert.equal(outsiderSend.success, false);
  assert.equal(outsiderSend.code, 'FORBIDDEN');

  // Client sends message
  const sent1 = await sendMessageWithClient(clientSb, clientId, {
    conversationId: convId,
    content: 'Hello, can we discuss your proposal?',
    messageType: 'text',
  });
  assert.equal(sent1.success, true);
  const msgId = sent1.message!.id;

  // Duplicate message within 10s blocked
  const dup = await sendMessageWithClient(clientSb, clientId, {
    conversationId: convId,
    content: 'Hello, can we discuss your proposal?',
    messageType: 'text',
  });
  assert.equal(dup.success, false);
  assert.equal(dup.code, 'DUPLICATE_MESSAGE');

  // Freelancer sees unread count = 1 & search works
  const inboxBefore = await listMyConversationsWithClient(freelancerSb, freelancerId, {
    search: 'MCP Release 3',
  });
  assert.equal(inboxBefore.success, true);
  assert.equal(inboxBefore.conversations.length, 1);
  assert.equal(inboxBefore.conversations[0].unreadCount, 1);

  // Mark conversation read
  const readRes = await markConversationReadWithClient(freelancerSb, freelancerId, convId);
  assert.equal(readRes.success, true);

  const inboxAfter = await listMyConversationsWithClient(freelancerSb, freelancerId, {});
  assert.equal(
    inboxAfter.conversations.find((c) => c.id === convId)?.unreadCount,
    0
  );

  // Outsider cannot read messages
  const outsiderRead = await getConversationMessagesWithClient(outsiderSb, outsiderId, {
    conversationId: convId,
    limit: 50,
  });
  assert.equal(outsiderRead.success, false);
  assert.equal(outsiderRead.code, 'FORBIDDEN');

  // Freelancer cannot edit or delete client's message
  const badEdit = await editMessageWithClient(freelancerSb, freelancerId, {
    messageId: msgId,
    content: 'Tampered',
  });
  assert.equal(badEdit.success, false);
  assert.equal(badEdit.code, 'FORBIDDEN');

  const badDelete = await deleteMessageWithClient(freelancerSb, freelancerId, msgId);
  assert.equal(badDelete.success, false);
  assert.equal(badDelete.code, 'FORBIDDEN');

  // Client edits own message, then soft-deletes it
  const goodEdit = await editMessageWithClient(clientSb, clientId, {
    messageId: msgId,
    content: 'Hello, can we schedule a quick call?',
  });
  assert.equal(goodEdit.success, true);
  assert.equal(goodEdit.message?.content, 'Hello, can we schedule a quick call?');
  assert.ok(goodEdit.message?.editedAt);

  const goodDel = await deleteMessageWithClient(clientSb, clientId, msgId);
  assert.equal(goodDel.success, true);

  // Cannot edit a deleted message
  const editDeleted = await editMessageWithClient(clientSb, clientId, {
    messageId: msgId,
    content: 'Too late',
  });
  assert.equal(editDeleted.success, false);
  assert.equal(editDeleted.code, 'INVALID_STATE');
});

test('Meeting domain: schedule, proposal transition, validation, notifications, email report, and privacy', async () => {
  const { db, clientId, freelancerId, outsiderId, proposalId } = seedMessagingDb();
  const clientSb = db.asUser(clientId);
  const freelancerSb = db.asUser(freelancerId);
  const outsiderSb = db.asUser(outsiderId);

  // Past date rejected
  const pastDate = await scheduleMeetingWithClient(clientSb, clientId, {
    proposalId,
    topic: 'Scope Review',
    date: '2020-01-01',
    time: '10:00',
    durationMinutes: 30,
    platform: 'Google Meet',
  });
  assert.equal(pastDate.success, false);
  assert.equal(pastDate.code, 'VALIDATION_ERROR');

  // Freelancer cannot schedule a meeting
  const unauthorized = await scheduleMeetingWithClient(freelancerSb, freelancerId, {
    proposalId,
    topic: 'Scope Review',
    date: '2027-06-15',
    time: '14:30',
    durationMinutes: 30,
    platform: 'Google Meet',
  });
  assert.equal(unauthorized.success, false);
  assert.equal(unauthorized.code, 'FORBIDDEN');

  // Client schedules valid future meeting
  const scheduled = await scheduleMeetingWithClient(
    clientSb,
    clientId,
    {
      proposalId,
      topic: 'Architecture & Timeline Review',
      date: '2027-06-15',
      time: '14:30',
      timezone: 'UTC',
      durationMinutes: 45,
      platform: 'Google Meet',
      meetingLink: 'https://meet.google.com/abc-defg-hij',
    },
    {
      emailDispatcher: async () => ({
        freelancerEmailStatus: 'sent',
        clientEmailStatus: 'sent',
        details: 'Freelancer email: sent; Client email: sent.',
      }),
    }
  );
  assert.equal(scheduled.success, true);
  assert.equal(scheduled.proposalStatus, 'interviewing');
  assert.equal(scheduled.notificationCreated, true);
  assert.equal(scheduled.emailDelivery?.freelancerEmailStatus, 'sent');
  const meetingId = scheduled.meeting!.meetingId;

  // Freelancer and Client can view meeting details & upcoming meetings; Outsider cannot
  const freelancerMeetings = await getUpcomingMeetingsWithClient(freelancerSb, freelancerId, {});
  assert.equal(freelancerMeetings.success, true);
  assert.equal(freelancerMeetings.total, 1);
  assert.equal(freelancerMeetings.meetings[0].meetingId, meetingId);

  const clientDetails = await getMeetingDetailsWithClient(clientSb, clientId, meetingId);
  assert.equal(clientDetails.success, true);
  assert.equal(clientDetails.meeting?.topic, 'Architecture & Timeline Review');

  const outsiderDetails = await getMeetingDetailsWithClient(outsiderSb, outsiderId, meetingId);
  assert.equal(outsiderDetails.success, false);
  assert.equal(outsiderDetails.code, 'NOT_FOUND');
});

test('HMAC Confirmation: validates, expires, prevents replay, and rejects wrong user/args', () => {
  const store = new InMemoryConsumedTokenStore();
  const secret = 'test-secret-key';
  const payloadHash = computeCanonicalPayloadHash({ conversationId: 'c1', content: 'hi' });

  const { token } = createSignedConfirmationToken(
    {
      userId: 'user-1',
      oauthClientId: 'claude-client',
      toolName: 'send_message',
      payloadHash,
      ttlSeconds: 60,
    },
    secret
  );

  // Wrong user
  const wrongUser = verifyAndConsumeConfirmationToken(
    token,
    {
      userId: 'user-2',
      oauthClientId: 'claude-client',
      toolName: 'send_message',
      payloadHash,
    },
    { secret, consumedStore: store }
  );
  assert.equal(wrongUser.valid, false);

  // Wrong args
  const wrongArgs = verifyAndConsumeConfirmationToken(
    token,
    {
      userId: 'user-1',
      oauthClientId: 'claude-client',
      toolName: 'send_message',
      payloadHash: computeCanonicalPayloadHash({ conversationId: 'c1', content: 'tampered' }),
    },
    { secret, consumedStore: store }
  );
  assert.equal(wrongArgs.valid, false);

  // Valid consume
  const ok = verifyAndConsumeConfirmationToken(
    token,
    {
      userId: 'user-1',
      oauthClientId: 'claude-client',
      toolName: 'send_message',
      payloadHash,
    },
    { secret, consumedStore: store }
  );
  assert.equal(ok.valid, true);

  // Replay rejected
  const replay = verifyAndConsumeConfirmationToken(
    token,
    {
      userId: 'user-1',
      oauthClientId: 'claude-client',
      toolName: 'send_message',
      payloadHash,
    },
    { secret, consumedStore: store }
  );
  assert.equal(replay.valid, false);

  // Expired token rejected
  const { token: expired } = createSignedConfirmationToken(
    {
      userId: 'user-1',
      oauthClientId: 'claude-client',
      toolName: 'schedule_meeting',
      payloadHash,
      ttlSeconds: -5,
    },
    secret
  );
  const expiredRes = verifyAndConsumeConfirmationToken(
    expired,
    {
      userId: 'user-1',
      oauthClientId: 'claude-client',
      toolName: 'schedule_meeting',
      payloadHash,
    },
    { secret, consumedStore: store }
  );
  assert.equal(expiredRes.valid, false);
});

test('Web MCP Handler: end-to-end Release 3 messaging & meeting flow over /mcp', async () => {
  const { db, clientId, freelancerId, proposalId } = seedMessagingDb();

  const config: McpServerConfig = {
    nodeEnv: 'test',
    port: 3001,
    publicUrl: 'https://workspace.example.com',
    supabaseUrl: 'https://supabase.example.co',
    supabasePublishableKey: 'sb_publishable_test',
    allowedHosts: ['workspace.example.com'],
    allowedOrigins: ['chatgpt.com', 'claude.ai', 'claude.com'],
    expectedIssuer: 'https://supabase.example.co/auth/v1',
    trustProxy: true,
    rateLimit: {
      windowMs: 60_000,
      unauthIpLimit: 100,
      userLimit: 100,
      oauthClientLimit: 100,
    },
  };

  const handler = createWebMcpHandler({
    config,
    supabaseFactory: {
      createUserScopedClient: (accessToken: string) => {
        const parts = accessToken.split('.');
        const payload = JSON.parse(
          Buffer.from(parts[1] || '', 'base64url').toString('utf8')
        ) as { sub?: string };
        return db.asUser(payload.sub || clientId);
      },
    },
  });

  const makeJwt = (sub: string, client_id: string) => {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub,
        aud: 'authenticated',
        iss: 'https://supabase.example.co/auth/v1',
        exp: Math.floor(Date.now() / 1000) + 3600,
        client_id,
      })
    ).toString('base64url');
    return `${header}.${payload}.sig`;
  };

  const callMcp = async (actorId: string, body: Record<string, unknown>) => {
    const res = await handler(
      new Request('https://workspace.example.com/mcp', {
        method: 'POST',
        headers: {
          host: 'workspace.example.com',
          origin: 'https://chatgpt.com',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${makeJwt(actorId, 'chatgpt-client')}`,
        },
        body: JSON.stringify(body),
      })
    );
    assert.equal(res.status, 200);
    const text = await res.text();
    const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
    return JSON.parse(dataLine ? dataLine.slice(6) : text);
  };

  // Start conversation
  const convRes = await callMcp(clientId, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'start_or_get_conversation', arguments: { proposalId } },
  });
  const conversationId = convRes.result.structuredContent.conversationId as string;
  assert.ok(conversationId);

  // Send message (2-step confirmation)
  const msgArgs = { conversationId, content: 'Hi! Ready for a quick kickoff chat?' };
  const msgPreview = await callMcp(clientId, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'send_message', arguments: msgArgs },
  });
  assert.equal(msgPreview.result.structuredContent.confirmationRequired, true);
  const msgToken = msgPreview.result.structuredContent.confirmationToken as string;

  const msgExec = await callMcp(clientId, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'send_message', arguments: { ...msgArgs, confirmationToken: msgToken } },
  });
  assert.equal(msgExec.result.structuredContent.sent, true);

  // Schedule meeting (2-step confirmation)
  const meetingArgs = {
    proposalId,
    topic: 'Kickoff Consultation',
    date: '2027-07-01',
    time: '15:00',
    durationMinutes: 30,
    platform: 'Google Meet',
  };
  const meetPreview = await callMcp(clientId, {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'schedule_meeting', arguments: meetingArgs },
  });
  assert.equal(meetPreview.result.structuredContent.confirmationRequired, true);
  const meetToken = meetPreview.result.structuredContent.confirmationToken as string;

  const meetExec = await callMcp(clientId, {
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'schedule_meeting',
      arguments: { ...meetingArgs, confirmationToken: meetToken },
    },
  });
  assert.equal(meetExec.result.structuredContent.scheduled, true);
  assert.equal(meetExec.result.structuredContent.proposalStatus, 'interviewing');

  // Freelancer reads upcoming meetings
  const upcoming = await callMcp(freelancerId, {
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'get_upcoming_meetings', arguments: {} },
  });
  assert.equal(upcoming.result.structuredContent.total, 1);
});
