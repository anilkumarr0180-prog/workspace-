import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { getPublicProfilesMap, type PublicProfileSummary } from './public-profiles';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MAX_MESSAGE_LENGTH = 5000;

export const ListMyConversationsParamsSchema = z
  .object({
    limit: z.number().int().min(1).max(50).optional().default(20),
    cursorLastMessageAt: z.string().datetime().optional(),
    cursorId: z.string().uuid('Invalid cursor conversation ID.').optional(),
    search: z.string().trim().max(200).optional(),
  })
  .strict();

export const GetConversationMessagesParamsSchema = z
  .object({
    conversationId: z.string().uuid('Invalid conversation ID.'),
    limit: z.number().int().min(1).max(100).optional().default(50),
    beforeCreatedAt: z.string().datetime().optional(),
  })
  .strict();

export const StartOrGetConversationParamsSchema = z
  .object({
    proposalId: z.string().uuid('Invalid proposal ID.').optional(),
    contractId: z.string().uuid('Invalid contract ID.').optional(),
    recipientId: z.string().uuid('Invalid recipient ID.').optional(),
    title: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

export const SendMessageParamsSchema = z
  .object({
    conversationId: z.string().uuid('Invalid conversation ID.'),
    content: z
      .string()
      .trim()
      .min(1, 'Message content cannot be empty.')
      .max(MAX_MESSAGE_LENGTH, `Message content must not exceed ${MAX_MESSAGE_LENGTH} characters.`),
    messageType: z.enum(['text']).optional().default('text'),
  })
  .strict();

export const MarkConversationReadParamsSchema = z
  .object({
    conversationId: z.string().uuid('Invalid conversation ID.'),
  })
  .strict();

export const EditMessageParamsSchema = z
  .object({
    messageId: z.string().uuid('Invalid message ID.'),
    content: z
      .string()
      .trim()
      .min(1, 'Updated message content cannot be empty.')
      .max(MAX_MESSAGE_LENGTH, `Message content must not exceed ${MAX_MESSAGE_LENGTH} characters.`),
  })
  .strict();

export const DeleteMessageParamsSchema = z
  .object({
    messageId: z.string().uuid('Invalid message ID.'),
  })
  .strict();

export type ListMyConversationsParams = z.infer<typeof ListMyConversationsParamsSchema>;
export type GetConversationMessagesParams = z.infer<typeof GetConversationMessagesParamsSchema>;
export type StartOrGetConversationParams = z.infer<typeof StartOrGetConversationParamsSchema>;
export type SendMessageParams = z.infer<typeof SendMessageParamsSchema>;
export type EditMessageParams = z.infer<typeof EditMessageParamsSchema>;

export interface ManagedMessage {
  id: string;
  conversationId: string;
  senderId: string;
  sender: PublicProfileSummary | null;
  content: string;
  messageType: string;
  isDeleted: boolean;
  editedAt: string | null;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ManagedConversation {
  id: string;
  title: string | null;
  jobId: string | null;
  proposalId: string | null;
  contractId: string | null;
  unreadCount: number;
  lastMessageAt: string | null;
  latestMessage: ManagedMessage | null;
  participants: PublicProfileSummary[];
  createdAt: string;
  updatedAt: string;
}

interface InboxRpcRow {
  id: string;
  created_by?: string | null;
  job_id?: string | null;
  proposal_id?: string | null;
  contract_id?: string | null;
  title?: string | null;
  last_message_at?: string | null;
  created_at: string;
  updated_at: string;
  unread_count?: number | null;
}

interface RawMessageRow {
  id: string;
  conversation_id: string;
  sender_id: string;
  content: string;
  message_type?: string | null;
  created_at: string;
  updated_at: string;
  edited_at?: string | null;
  deleted_at?: string | null;
}

function mapMessageRow(
  row: RawMessageRow,
  profiles: Map<string, PublicProfileSummary>
): ManagedMessage {
  const isDeleted = Boolean(row.deleted_at);
  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    sender: profiles.get(row.sender_id) ?? null,
    content: isDeleted ? '[Message deleted]' : row.content,
    messageType: row.message_type || 'text',
    isDeleted,
    editedAt: row.edited_at ?? null,
    deletedAt: row.deleted_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function verifyConversationMembership(
  supabase: SupabaseClient,
  conversationId: string,
  userId: string
): Promise<{ isMember: boolean; error?: string }> {
  const { data, error } = await supabase
    .from('conversation_participants')
    .select('id')
    .eq('conversation_id', conversationId)
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    return { isMember: false, error: error.message };
  }
  return { isMember: Boolean(data) };
}

/**
 * List conversations for the authenticated user using the `get_inbox_conversations` RPC,
 * enriched with counterpart public profiles and latest message details.
 */
export async function listMyConversationsWithClient(
  supabase: SupabaseClient,
  userId: string,
  params: Partial<ListMyConversationsParams> = {}
): Promise<{
  success: boolean;
  conversations: ManagedConversation[];
  hasMore: boolean;
  nextCursor: { lastMessageAt: string | null; id: string } | null;
  total: number;
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return {
      success: false,
      conversations: [],
      hasMore: false,
      nextCursor: null,
      total: 0,
      error: 'Authentication required.',
      code: 'UNAUTHENTICATED',
    };
  }

  const parsed = ListMyConversationsParamsSchema.safeParse(params);
  if (!parsed.success) {
    return {
      success: false,
      conversations: [],
      hasMore: false,
      nextCursor: null,
      total: 0,
      error: parsed.error.issues.map((i) => i.message).join(' '),
      code: 'VALIDATION_ERROR',
    };
  }

  const { limit, cursorLastMessageAt, cursorId, search } = parsed.data;
  if ((cursorLastMessageAt && !cursorId) || (!cursorLastMessageAt && cursorId)) {
    return {
      success: false,
      conversations: [],
      hasMore: false,
      nextCursor: null,
      total: 0,
      error: 'Both cursorLastMessageAt and cursorId must be provided together.',
      code: 'VALIDATION_ERROR',
    };
  }

  const { data: rpcData, error: rpcError } = await supabase.rpc(
    'get_inbox_conversations',
    {
      p_limit: limit,
      p_cursor_last_message_at: cursorLastMessageAt ?? null,
      p_cursor_id: cursorId ?? null,
      p_search: search ?? null,
    }
  );

  if (rpcError) {
    return {
      success: false,
      conversations: [],
      hasMore: false,
      nextCursor: null,
      total: 0,
      error: rpcError.message,
      code: rpcError.code === '42501' ? 'FORBIDDEN' : 'DATABASE_ERROR',
    };
  }

  const payload = (rpcData ?? {}) as {
    conversations?: InboxRpcRow[];
    has_more?: boolean;
  };

  const rawRows = Array.isArray(payload.conversations)
    ? payload.conversations.slice(0, limit)
    : [];

  if (rawRows.length === 0) {
    return {
      success: true,
      conversations: [],
      hasMore: false,
      nextCursor: null,
      total: 0,
    };
  }

  const convIds = rawRows.map((c) => c.id);

  const [participantsRes, messagesRes] = await Promise.all([
    supabase
      .from('conversation_participants')
      .select('conversation_id, user_id')
      .in('conversation_id', convIds),
    supabase
      .from('messages')
      .select(
        'id, conversation_id, sender_id, content, message_type, created_at, updated_at, edited_at, deleted_at'
      )
      .in('conversation_id', convIds)
      .order('created_at', { ascending: false }),
  ]);

  const participantRows = (participantsRes.data || []) as Array<{
    conversation_id: string;
    user_id: string;
  }>;
  const messageRows = (messagesRes.data || []) as RawMessageRow[];

  const allUserIds = new Set<string>();
  for (const p of participantRows) {
    allUserIds.add(p.user_id);
  }
  for (const m of messageRows) {
    allUserIds.add(m.sender_id);
  }

  const profiles = await getPublicProfilesMap(supabase, Array.from(allUserIds));

  const participantsByConv = new Map<string, PublicProfileSummary[]>();
  for (const p of participantRows) {
    if (p.user_id === userId) continue;
    const summary = profiles.get(p.user_id);
    if (!summary) continue;
    const list = participantsByConv.get(p.conversation_id) ?? [];
    list.push(summary);
    participantsByConv.set(p.conversation_id, list);
  }

  const latestMessageByConv = new Map<string, ManagedMessage>();
  for (const m of messageRows) {
    if (!latestMessageByConv.has(m.conversation_id)) {
      latestMessageByConv.set(m.conversation_id, mapMessageRow(m, profiles));
    }
  }

  let conversations: ManagedConversation[] = rawRows.map((c) => ({
    id: c.id,
    title: c.title ?? null,
    jobId: c.job_id ?? null,
    proposalId: c.proposal_id ?? null,
    contractId: c.contract_id ?? null,
    unreadCount: Number(c.unread_count ?? 0),
    lastMessageAt: c.last_message_at ?? null,
    latestMessage: latestMessageByConv.get(c.id) ?? null,
    participants: participantsByConv.get(c.id) ?? [],
    createdAt: c.created_at,
    updatedAt: c.updated_at,
  }));

  if (search) {
    const q = search.toLowerCase();
    conversations = conversations.filter((conv) => {
      if (conv.title?.toLowerCase().includes(q)) return true;
      if (conv.latestMessage?.content.toLowerCase().includes(q)) return true;
      return conv.participants.some(
        (p) =>
          p.fullName.toLowerCase().includes(q) ||
          p.username.toLowerCase().includes(q)
      );
    });
  }

  const last = rawRows[rawRows.length - 1];
  const hasMore = Boolean(payload.has_more);

  return {
    success: true,
    conversations,
    hasMore,
    nextCursor: hasMore && last
      ? { lastMessageAt: last.last_message_at ?? null, id: last.id }
      : null,
    total: conversations.length,
  };
}

/**
 * Retrieve paginated chronological messages for an authorized conversation.
 */
export async function getConversationMessagesWithClient(
  supabase: SupabaseClient,
  userId: string,
  params: GetConversationMessagesParams
): Promise<{
  success: boolean;
  conversationId?: string;
  messages: ManagedMessage[];
  hasMore: boolean;
  nextCursor: string | null;
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return {
      success: false,
      messages: [],
      hasMore: false,
      nextCursor: null,
      error: 'Authentication required.',
      code: 'UNAUTHENTICATED',
    };
  }

  const parsed = GetConversationMessagesParamsSchema.safeParse(params);
  if (!parsed.success) {
    return {
      success: false,
      messages: [],
      hasMore: false,
      nextCursor: null,
      error: parsed.error.issues.map((i) => i.message).join(' '),
      code: 'VALIDATION_ERROR',
    };
  }

  const { conversationId, limit, beforeCreatedAt } = parsed.data;
  const membership = await verifyConversationMembership(
    supabase,
    conversationId,
    userId
  );
  if (membership.error) {
    return {
      success: false,
      messages: [],
      hasMore: false,
      nextCursor: null,
      error: membership.error,
      code: 'DATABASE_ERROR',
    };
  }
  if (!membership.isMember) {
    return {
      success: false,
      messages: [],
      hasMore: false,
      nextCursor: null,
      error: 'Unauthorized: you are not a participant in this conversation.',
      code: 'FORBIDDEN',
    };
  }

  let query = supabase
    .from('messages')
    .select(
      'id, conversation_id, sender_id, content, message_type, created_at, updated_at, edited_at, deleted_at'
    )
    .eq('conversation_id', conversationId);

  if (beforeCreatedAt) {
    query = query.lt('created_at', beforeCreatedAt);
  }

  const { data: rows, error: msgErr } = await query
    .order('created_at', { ascending: false })
    .limit(limit + 1);

  if (msgErr) {
    return {
      success: false,
      messages: [],
      hasMore: false,
      nextCursor: null,
      error: msgErr.message,
      code: 'DATABASE_ERROR',
    };
  }

  const typedRows = (rows || []) as RawMessageRow[];
  const hasMore = typedRows.length > limit;
  const pageRowsDesc = typedRows.slice(0, limit);
  const chronologicalRows = [...pageRowsDesc].reverse();

  const profiles = await getPublicProfilesMap(
    supabase,
    chronologicalRows.map((m) => m.sender_id)
  );
  const messages = chronologicalRows.map((m) => mapMessageRow(m, profiles));

  return {
    success: true,
    conversationId,
    messages,
    hasMore,
    nextCursor: hasMore && messages.length > 0 ? messages[0].createdAt : null,
  };
}

/**
 * Initialize or retrieve an existing conversation for a proposal, contract,
 * or direct inquiry using the authoritative PostgreSQL RPCs.
 */
export async function startOrGetConversationWithClient(
  supabase: SupabaseClient,
  userId: string,
  params: StartOrGetConversationParams
): Promise<{
  success: boolean;
  conversationId?: string;
  conversationType?: 'proposal' | 'contract' | 'direct';
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return {
      success: false,
      error: 'Authentication required.',
      code: 'UNAUTHENTICATED',
    };
  }

  const parsed = StartOrGetConversationParamsSchema.safeParse(params);
  if (!parsed.success) {
    return {
      success: false,
      error: parsed.error.issues.map((i) => i.message).join(' '),
      code: 'VALIDATION_ERROR',
    };
  }

  const { proposalId, contractId, recipientId, title } = parsed.data;
  const providedCount = [proposalId, contractId, recipientId].filter(Boolean).length;

  if (providedCount !== 1) {
    return {
      success: false,
      error: 'Provide exactly one of proposalId, contractId, or recipientId.',
      code: 'VALIDATION_ERROR',
    };
  }

  if (proposalId) {
    const { data: convId, error: rpcError } = await supabase.rpc(
      'create_or_get_proposal_conversation',
      { p_proposal_id: proposalId }
    );
    if (rpcError || !convId) {
      return {
        success: false,
        error: rpcError?.message || 'Failed to initialize proposal conversation.',
        code: rpcError?.code === '42501' ? 'FORBIDDEN' : 'DATABASE_ERROR',
      };
    }
    return {
      success: true,
      conversationId: String(convId),
      conversationType: 'proposal',
    };
  }

  if (contractId) {
    const { data: convId, error: rpcError } = await supabase.rpc(
      'create_or_get_contract_conversation',
      { p_contract_id: contractId }
    );
    if (rpcError || !convId) {
      return {
        success: false,
        error: rpcError?.message || 'Failed to initialize contract conversation.',
        code: rpcError?.code === '42501' ? 'FORBIDDEN' : 'DATABASE_ERROR',
      };
    }
    return {
      success: true,
      conversationId: String(convId),
      conversationType: 'contract',
    };
  }

  // Direct inquiry conversation
  if (recipientId === userId) {
    return {
      success: false,
      error: 'Cannot start a conversation with yourself.',
      code: 'VALIDATION_ERROR',
    };
  }

  const { data: convId, error: rpcError } = await supabase.rpc(
    'create_or_get_direct_conversation',
    {
      p_recipient_id: recipientId,
      p_title: title || 'Direct Inquiry',
    }
  );
  if (rpcError || !convId) {
    return {
      success: false,
      error: rpcError?.message || 'Failed to initialize direct conversation.',
      code: rpcError?.code === '42501' ? 'FORBIDDEN' : 'DATABASE_ERROR',
    };
  }

  return {
    success: true,
    conversationId: String(convId),
    conversationType: 'direct',
  };
}

/**
 * Send a text message in an authorized conversation using the user-scoped client.
 */
export async function sendMessageWithClient(
  supabase: SupabaseClient,
  userId: string,
  params: SendMessageParams
): Promise<{
  success: boolean;
  message?: ManagedMessage;
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return {
      success: false,
      error: 'Authentication required.',
      code: 'UNAUTHENTICATED',
    };
  }

  const parsed = SendMessageParamsSchema.safeParse(params);
  if (!parsed.success) {
    return {
      success: false,
      error: parsed.error.issues.map((i) => i.message).join(' '),
      code: 'VALIDATION_ERROR',
    };
  }

  const { conversationId, content, messageType } = parsed.data;
  const membership = await verifyConversationMembership(
    supabase,
    conversationId,
    userId
  );
  if (membership.error) {
    return { success: false, error: membership.error, code: 'DATABASE_ERROR' };
  }
  if (!membership.isMember) {
    return {
      success: false,
      error: 'Unauthorized: you are not a participant in this conversation.',
      code: 'FORBIDDEN',
    };
  }

  // Duplicate submission protection: reject identical message sent within the last 10 seconds
  const { data: recentRows } = await supabase
    .from('messages')
    .select('id, sender_id, content, created_at, deleted_at')
    .eq('conversation_id', conversationId)
    .eq('sender_id', userId)
    .order('created_at', { ascending: false })
    .limit(1);

  const latestOwn = (recentRows || [])[0] as RawMessageRow | undefined;
  if (
    latestOwn &&
    !latestOwn.deleted_at &&
    latestOwn.content.trim() === content &&
    Date.now() - new Date(latestOwn.created_at).getTime() < 10_000
  ) {
    return {
      success: false,
      error: 'Duplicate message detected. An identical message was just sent.',
      code: 'DUPLICATE_MESSAGE',
    };
  }

  const { data: inserted, error: insertError } = await supabase
    .from('messages')
    .insert({
      conversation_id: conversationId,
      sender_id: userId,
      content,
      message_type: messageType,
    })
    .select(
      'id, conversation_id, sender_id, content, message_type, created_at, updated_at, edited_at, deleted_at'
    )
    .single();

  if (insertError || !inserted) {
    return {
      success: false,
      error: insertError?.message || 'Failed to send message.',
      code: insertError?.code === '42501' ? 'FORBIDDEN' : 'DATABASE_ERROR',
    };
  }

  const profiles = await getPublicProfilesMap(supabase, [userId]);
  return {
    success: true,
    message: mapMessageRow(inserted as RawMessageRow, profiles),
  };
}

/**
 * Mark a conversation as read for the authenticated participant via `mark_conversation_read` RPC.
 */
export async function markConversationReadWithClient(
  supabase: SupabaseClient,
  userId: string,
  conversationId: string
): Promise<{
  success: boolean;
  conversationId?: string;
  markedReadAt?: string;
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return {
      success: false,
      error: 'Authentication required.',
      code: 'UNAUTHENTICATED',
    };
  }
  if (!conversationId || !UUID_REGEX.test(conversationId.trim())) {
    return {
      success: false,
      error: 'Invalid conversation ID.',
      code: 'VALIDATION_ERROR',
    };
  }

  const trimmedId = conversationId.trim();
  const membership = await verifyConversationMembership(supabase, trimmedId, userId);
  if (membership.error) {
    return { success: false, error: membership.error, code: 'DATABASE_ERROR' };
  }
  if (!membership.isMember) {
    return {
      success: false,
      error: 'Unauthorized: you are not a participant in this conversation.',
      code: 'FORBIDDEN',
    };
  }

  const { error: rpcError } = await supabase.rpc('mark_conversation_read', {
    p_conversation_id: trimmedId,
  });

  if (rpcError) {
    return {
      success: false,
      error: rpcError.message,
      code: rpcError.code === '42501' ? 'FORBIDDEN' : 'DATABASE_ERROR',
    };
  }

  return {
    success: true,
    conversationId: trimmedId,
    markedReadAt: new Date().toISOString(),
  };
}

/**
 * Edit an existing message owned by the authenticated sender via user-scoped RLS.
 */
export async function editMessageWithClient(
  supabase: SupabaseClient,
  userId: string,
  params: EditMessageParams
): Promise<{
  success: boolean;
  message?: ManagedMessage;
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return {
      success: false,
      error: 'Authentication required.',
      code: 'UNAUTHENTICATED',
    };
  }

  const parsed = EditMessageParamsSchema.safeParse(params);
  if (!parsed.success) {
    return {
      success: false,
      error: parsed.error.issues.map((i) => i.message).join(' '),
      code: 'VALIDATION_ERROR',
    };
  }

  const { messageId, content } = parsed.data;
  const { data: existing, error: findErr } = await supabase
    .from('messages')
    .select(
      'id, conversation_id, sender_id, content, message_type, created_at, updated_at, edited_at, deleted_at'
    )
    .eq('id', messageId)
    .maybeSingle();

  if (findErr) {
    return { success: false, error: findErr.message, code: 'DATABASE_ERROR' };
  }
  if (!existing) {
    return {
      success: false,
      error: 'Message not found or not accessible.',
      code: 'NOT_FOUND',
    };
  }

  const typed = existing as RawMessageRow;
  if (typed.sender_id !== userId) {
    return {
      success: false,
      error: 'Unauthorized: only the original sender can edit this message.',
      code: 'FORBIDDEN',
    };
  }
  if (typed.deleted_at) {
    return {
      success: false,
      error: 'Cannot edit a deleted message.',
      code: 'INVALID_STATE',
    };
  }

  const editedAtIso = new Date().toISOString();
  const { data: updated, error: updateErr } = await supabase
    .from('messages')
    .update({ content, edited_at: editedAtIso })
    .eq('id', messageId)
    .eq('sender_id', userId)
    .select(
      'id, conversation_id, sender_id, content, message_type, created_at, updated_at, edited_at, deleted_at'
    )
    .maybeSingle();

  if (updateErr) {
    return {
      success: false,
      error: updateErr.message,
      code: updateErr.code === '42501' ? 'FORBIDDEN' : 'DATABASE_ERROR',
    };
  }
  if (!updated) {
    return {
      success: false,
      error: 'Message could not be updated.',
      code: 'NOT_FOUND',
    };
  }

  const profiles = await getPublicProfilesMap(supabase, [userId]);
  return {
    success: true,
    message: mapMessageRow(updated as RawMessageRow, profiles),
  };
}

/**
 * Soft-delete an existing message owned by the authenticated sender via user-scoped RLS.
 */
export async function deleteMessageWithClient(
  supabase: SupabaseClient,
  userId: string,
  messageId: string
): Promise<{
  success: boolean;
  messageId?: string;
  deletedAt?: string;
  updatedAt?: string;
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return {
      success: false,
      error: 'Authentication required.',
      code: 'UNAUTHENTICATED',
    };
  }
  if (!messageId || !UUID_REGEX.test(messageId.trim())) {
    return {
      success: false,
      error: 'Invalid message ID.',
      code: 'VALIDATION_ERROR',
    };
  }

  const trimmedId = messageId.trim();
  const { data: existing, error: findErr } = await supabase
    .from('messages')
    .select('id, sender_id, deleted_at')
    .eq('id', trimmedId)
    .maybeSingle();

  if (findErr) {
    return { success: false, error: findErr.message, code: 'DATABASE_ERROR' };
  }
  if (!existing) {
    return {
      success: false,
      error: 'Message not found or not accessible.',
      code: 'NOT_FOUND',
    };
  }

  if (existing.sender_id !== userId) {
    return {
      success: false,
      error: 'Unauthorized: only the original sender can delete this message.',
      code: 'FORBIDDEN',
    };
  }
  if (existing.deleted_at) {
    return {
      success: false,
      error: 'Message has already been deleted.',
      code: 'INVALID_STATE',
    };
  }

  const deletedAtIso = new Date().toISOString();
  const { data: updated, error: updateErr } = await supabase
    .from('messages')
    .update({ deleted_at: deletedAtIso })
    .eq('id', trimmedId)
    .eq('sender_id', userId)
    .select('id, deleted_at, updated_at')
    .maybeSingle();

  if (updateErr) {
    return {
      success: false,
      error: updateErr.message,
      code: updateErr.code === '42501' ? 'FORBIDDEN' : 'DATABASE_ERROR',
    };
  }
  if (!updated) {
    return {
      success: false,
      error: 'Message could not be deleted.',
      code: 'NOT_FOUND',
    };
  }

  return {
    success: true,
    messageId: updated.id,
    deletedAt: updated.deleted_at ?? deletedAtIso,
    updatedAt: updated.updated_at ?? deletedAtIso,
  };
}
