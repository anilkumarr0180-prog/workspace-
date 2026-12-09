import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { AuthenticatedMcpContext } from '../auth.ts';
import {
  computeCanonicalPayloadHash,
  createSignedConfirmationToken,
  verifyAndConsumeConfirmationToken,
  type InMemoryConsumedTokenStore,
} from '../../../../lib/domain/confirmation.ts';
import {
  DeleteMessageParamsSchema,
  EditMessageParamsSchema,
  GetConversationMessagesParamsSchema,
  ListMyConversationsParamsSchema,
  MarkConversationReadParamsSchema,
  SendMessageParamsSchema,
  StartOrGetConversationParamsSchema,
  deleteMessageWithClient,
  editMessageWithClient,
  getConversationMessagesWithClient,
  listMyConversationsWithClient,
  markConversationReadWithClient,
  sendMessageWithClient,
  startOrGetConversationWithClient,
} from '../../../../lib/domain/messaging-management.ts';

function toolSuccess(data: Record<string, unknown>) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
    structuredContent: data,
  };
}

function toolError(code: string, message: string) {
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({ error: { code, message } }),
      },
    ],
  };
}

function logToolAudit(entry: {
  tool: string;
  userId: string;
  clientId: string | null;
  targetId: string;
  action: string;
}) {
  console.log(
    JSON.stringify({
      level: 'info',
      event: 'mcp_tool_audit',
      timestamp: new Date().toISOString(),
      ...entry,
    })
  );
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const DESTRUCTIVE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;

export interface RegisterMessagingToolsOptions {
  confirmationSecret?: string;
  consumedTokenStore?: InMemoryConsumedTokenStore;
}

const confirmationTokenField = z
  .string()
  .min(10)
  .optional()
  .describe(
    'Single-use server confirmation token returned by the preview step before executing this action.'
  );

const SendMessageToolInputSchema = SendMessageParamsSchema.extend({
  confirmationToken: confirmationTokenField,
}).strict();

const EditMessageToolInputSchema = EditMessageParamsSchema.extend({
  confirmationToken: confirmationTokenField,
}).strict();

const DeleteMessageToolInputSchema = DeleteMessageParamsSchema.extend({
  confirmationToken: confirmationTokenField,
}).strict();

/**
 * Registers the 7 Release 3 Messaging MCP tools on a request-scoped McpServer.
 */
export function registerMessagingTools(
  server: McpServer,
  ctx: AuthenticatedMcpContext,
  options: RegisterMessagingToolsOptions = {}
): void {
  // 1. list_my_conversations
  server.registerTool(
    'list_my_conversations',
    {
      title: 'List My Conversations',
      description:
        'Lists the authenticated user inbox conversations with unread counts, latest message preview, counterpart public profiles, search, and cursor pagination.',
      inputSchema: ListMyConversationsParamsSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (rawArgs) => {
      const parsed = ListMyConversationsParamsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const result = await listMyConversationsWithClient(
        ctx.supabase,
        ctx.userId,
        parsed.data
      );
      if (!result.success) {
        return toolError(
          result.code || 'CONVERSATIONS_FETCH_FAILED',
          result.error || 'Failed to load conversations.'
        );
      }

      return toolSuccess({
        conversations: result.conversations,
        hasMore: result.hasMore,
        nextCursor: result.nextCursor,
        total: result.total,
      });
    }
  );

  // 2. get_conversation_messages
  server.registerTool(
    'get_conversation_messages',
    {
      title: 'Get Conversation Messages',
      description:
        'Fetches chronological paginated messages for a conversation in which the authenticated user is a participant.',
      inputSchema: GetConversationMessagesParamsSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (rawArgs) => {
      const parsed = GetConversationMessagesParamsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const result = await getConversationMessagesWithClient(
        ctx.supabase,
        ctx.userId,
        parsed.data
      );
      if (!result.success) {
        return toolError(
          result.code || 'MESSAGES_FETCH_FAILED',
          result.error || 'Failed to load messages.'
        );
      }

      return toolSuccess({
        conversationId: result.conversationId,
        messages: result.messages,
        hasMore: result.hasMore,
        nextCursor: result.nextCursor,
      });
    }
  );

  // 3. start_or_get_conversation
  server.registerTool(
    'start_or_get_conversation',
    {
      title: 'Start or Get Conversation',
      description:
        'Initializes or retrieves an existing conversation for a proposalId, contractId, or direct recipientId (provide exactly one).',
      inputSchema: StartOrGetConversationParamsSchema,
      annotations: WRITE_ANNOTATIONS,
    },
    async (rawArgs) => {
      const parsed = StartOrGetConversationParamsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const result = await startOrGetConversationWithClient(
        ctx.supabase,
        ctx.userId,
        parsed.data
      );
      if (!result.success || !result.conversationId) {
        return toolError(
          result.code || 'CONVERSATION_INIT_FAILED',
          result.error || 'Failed to initialize conversation.'
        );
      }

      logToolAudit({
        tool: 'start_or_get_conversation',
        userId: ctx.userId,
        clientId: ctx.clientId,
        targetId: result.conversationId,
        action: `initialized_${result.conversationType}_conversation`,
      });

      return toolSuccess({
        conversationId: result.conversationId,
        conversationType: result.conversationType,
      });
    }
  );

  // 4. send_message
  server.registerTool(
    'send_message',
    {
      title: 'Send Message',
      description:
        'Sends a message to a conversation using a two-step confirmation flow. Call without confirmationToken first to obtain a preview and confirmationToken, show the message to the user, and call again with confirmationToken after explicit user confirmation.',
      inputSchema: SendMessageToolInputSchema,
      annotations: WRITE_ANNOTATIONS,
    },
    async (rawArgs) => {
      const { confirmationToken, ...msgInput } = rawArgs;
      const parsed = SendMessageParamsSchema.safeParse(msgInput);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const input = parsed.data;
      const payloadHash = computeCanonicalPayloadHash(input);

      if (!confirmationToken) {
        const { data: participant, error: partErr } = await ctx.supabase
          .from('conversation_participants')
          .select('id')
          .eq('conversation_id', input.conversationId)
          .eq('user_id', ctx.userId)
          .maybeSingle();

        if (partErr) {
          return toolError('DATABASE_ERROR', partErr.message);
        }
        if (!participant) {
          return toolError(
            'FORBIDDEN',
            'Unauthorized: you are not a participant in this conversation.'
          );
        }

        const { token, expiresAt } = createSignedConfirmationToken(
          {
            userId: ctx.userId,
            oauthClientId: ctx.clientId,
            toolName: 'send_message',
            payloadHash,
          },
          options.confirmationSecret
        );

        return toolSuccess({
          confirmationRequired: true,
          action: 'send_message',
          message:
            'Show this message preview to the user and ask for explicit confirmation before calling send_message again with confirmationToken.',
          preview: {
            conversationId: input.conversationId,
            contentExcerpt:
              input.content.length > 240
                ? `${input.content.slice(0, 240)}...`
                : input.content,
          },
          confirmationToken: token,
          expiresAt,
        });
      }

      const verified = verifyAndConsumeConfirmationToken(
        confirmationToken,
        {
          userId: ctx.userId,
          oauthClientId: ctx.clientId,
          toolName: 'send_message',
          payloadHash,
        },
        {
          secret: options.confirmationSecret,
          consumedStore: options.consumedTokenStore,
        }
      );
      if (!verified.valid) {
        return toolError('CONFIRMATION_INVALID', verified.reason);
      }

      const result = await sendMessageWithClient(ctx.supabase, ctx.userId, input);
      if (!result.success || !result.message) {
        return toolError(
          result.code || 'MESSAGE_SEND_FAILED',
          result.error || 'Failed to send message.'
        );
      }

      logToolAudit({
        tool: 'send_message',
        userId: ctx.userId,
        clientId: ctx.clientId,
        targetId: result.message.id,
        action: 'sent_message',
      });

      return toolSuccess({
        sent: true,
        message: result.message,
      });
    }
  );

  // 5. mark_conversation_read
  server.registerTool(
    'mark_conversation_read',
    {
      title: 'Mark Conversation Read',
      description:
        'Marks all messages in an authorized conversation as read for the authenticated user.',
      inputSchema: MarkConversationReadParamsSchema,
      annotations: WRITE_ANNOTATIONS,
    },
    async (rawArgs) => {
      const parsed = MarkConversationReadParamsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const result = await markConversationReadWithClient(
        ctx.supabase,
        ctx.userId,
        parsed.data.conversationId
      );
      if (!result.success) {
        return toolError(
          result.code || 'MARK_READ_FAILED',
          result.error || 'Failed to mark conversation as read.'
        );
      }

      logToolAudit({
        tool: 'mark_conversation_read',
        userId: ctx.userId,
        clientId: ctx.clientId,
        targetId: parsed.data.conversationId,
        action: 'marked_read',
      });

      return toolSuccess({
        markedRead: true,
        conversationId: result.conversationId,
        markedReadAt: result.markedReadAt,
      });
    }
  );

  // 6. edit_message
  server.registerTool(
    'edit_message',
    {
      title: 'Edit Message',
      description:
        'Edits an existing non-deleted message owned by the authenticated sender. Call without confirmationToken first to obtain a preview and confirmationToken, ask the user to confirm, then call again with confirmationToken.',
      inputSchema: EditMessageToolInputSchema,
      annotations: WRITE_ANNOTATIONS,
    },
    async (rawArgs) => {
      const { confirmationToken, ...editInput } = rawArgs;
      const parsed = EditMessageParamsSchema.safeParse(editInput);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const input = parsed.data;
      const payloadHash = computeCanonicalPayloadHash(input);

      if (!confirmationToken) {
        const { data: existing, error: findErr } = await ctx.supabase
          .from('messages')
          .select('id, sender_id, content, deleted_at')
          .eq('id', input.messageId)
          .maybeSingle();

        if (findErr) {
          return toolError('DATABASE_ERROR', findErr.message);
        }
        if (!existing) {
          return toolError('NOT_FOUND', 'Message not found or not accessible.');
        }
        if (existing.sender_id !== ctx.userId) {
          return toolError(
            'FORBIDDEN',
            'Unauthorized: only the original sender can edit this message.'
          );
        }
        if (existing.deleted_at) {
          return toolError('INVALID_STATE', 'Cannot edit a deleted message.');
        }

        const { token, expiresAt } = createSignedConfirmationToken(
          {
            userId: ctx.userId,
            oauthClientId: ctx.clientId,
            toolName: 'edit_message',
            payloadHash,
          },
          options.confirmationSecret
        );

        return toolSuccess({
          confirmationRequired: true,
          action: 'edit_message',
          message:
            'Show this message edit preview to the user and ask for confirmation before calling edit_message again with confirmationToken.',
          preview: {
            messageId: input.messageId,
            previousContentExcerpt:
              existing.content.length > 160
                ? `${existing.content.slice(0, 160)}...`
                : existing.content,
            newContentExcerpt:
              input.content.length > 160
                ? `${input.content.slice(0, 160)}...`
                : input.content,
          },
          confirmationToken: token,
          expiresAt,
        });
      }

      const verified = verifyAndConsumeConfirmationToken(
        confirmationToken,
        {
          userId: ctx.userId,
          oauthClientId: ctx.clientId,
          toolName: 'edit_message',
          payloadHash,
        },
        {
          secret: options.confirmationSecret,
          consumedStore: options.consumedTokenStore,
        }
      );
      if (!verified.valid) {
        return toolError('CONFIRMATION_INVALID', verified.reason);
      }

      const result = await editMessageWithClient(ctx.supabase, ctx.userId, input);
      if (!result.success || !result.message) {
        return toolError(
          result.code || 'MESSAGE_EDIT_FAILED',
          result.error || 'Failed to edit message.'
        );
      }

      logToolAudit({
        tool: 'edit_message',
        userId: ctx.userId,
        clientId: ctx.clientId,
        targetId: result.message.id,
        action: 'edited_message',
      });

      return toolSuccess({
        edited: true,
        message: result.message,
      });
    }
  );

  // 7. delete_message
  server.registerTool(
    'delete_message',
    {
      title: 'Delete Message',
      description:
        'Soft-deletes an existing message owned by the authenticated sender. Call without confirmationToken first to obtain a preview and confirmationToken, ask the user to confirm, then call again with confirmationToken.',
      inputSchema: DeleteMessageToolInputSchema,
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    async (rawArgs) => {
      const { confirmationToken, ...delInput } = rawArgs;
      const parsed = DeleteMessageParamsSchema.safeParse(delInput);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const input = parsed.data;
      const payloadHash = computeCanonicalPayloadHash(input);

      if (!confirmationToken) {
        const { data: existing, error: findErr } = await ctx.supabase
          .from('messages')
          .select('id, sender_id, content, deleted_at')
          .eq('id', input.messageId)
          .maybeSingle();

        if (findErr) {
          return toolError('DATABASE_ERROR', findErr.message);
        }
        if (!existing) {
          return toolError('NOT_FOUND', 'Message not found or not accessible.');
        }
        if (existing.sender_id !== ctx.userId) {
          return toolError(
            'FORBIDDEN',
            'Unauthorized: only the original sender can delete this message.'
          );
        }
        if (existing.deleted_at) {
          return toolError('INVALID_STATE', 'Message has already been deleted.');
        }

        const { token, expiresAt } = createSignedConfirmationToken(
          {
            userId: ctx.userId,
            oauthClientId: ctx.clientId,
            toolName: 'delete_message',
            payloadHash,
          },
          options.confirmationSecret
        );

        return toolSuccess({
          confirmationRequired: true,
          action: 'delete_message',
          message:
            'Confirm with the user before soft-deleting this message, then call delete_message again with confirmationToken.',
          preview: {
            messageId: input.messageId,
            contentExcerpt:
              existing.content.length > 160
                ? `${existing.content.slice(0, 160)}...`
                : existing.content,
          },
          confirmationToken: token,
          expiresAt,
        });
      }

      const verified = verifyAndConsumeConfirmationToken(
        confirmationToken,
        {
          userId: ctx.userId,
          oauthClientId: ctx.clientId,
          toolName: 'delete_message',
          payloadHash,
        },
        {
          secret: options.confirmationSecret,
          consumedStore: options.consumedTokenStore,
        }
      );
      if (!verified.valid) {
        return toolError('CONFIRMATION_INVALID', verified.reason);
      }

      const result = await deleteMessageWithClient(
        ctx.supabase,
        ctx.userId,
        input.messageId
      );
      if (!result.success) {
        return toolError(
          result.code || 'MESSAGE_DELETE_FAILED',
          result.error || 'Failed to delete message.'
        );
      }

      logToolAudit({
        tool: 'delete_message',
        userId: ctx.userId,
        clientId: ctx.clientId,
        targetId: input.messageId,
        action: 'deleted_message',
      });

      return toolSuccess({
        deleted: true,
        messageId: result.messageId,
        deletedAt: result.deletedAt,
      });
    }
  );
}
