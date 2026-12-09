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
  GetMeetingDetailsParamsSchema,
  GetUpcomingMeetingsParamsSchema,
  ScheduleMeetingParamsSchema,
  getMeetingDetailsWithClient,
  getUpcomingMeetingsWithClient,
  scheduleMeetingWithClient,
  type MeetingEmailDispatcher,
} from '../../../../lib/domain/meeting-management.ts';
import { dispatchMeetingEmailsSafely } from '../../../../lib/domain/meeting-email.ts';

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

export interface RegisterMeetingToolsOptions {
  confirmationSecret?: string;
  consumedTokenStore?: InMemoryConsumedTokenStore;
  emailDispatcher?: MeetingEmailDispatcher;
}

const ScheduleMeetingToolInputSchema = ScheduleMeetingParamsSchema.extend({
  confirmationToken: z
    .string()
    .min(10)
    .optional()
    .describe(
      'Single-use server confirmation token returned by the preview step before scheduling this meeting.'
    ),
}).strict();

/**
 * Registers the 3 Release 3 Meeting MCP tools (`schedule_meeting`,
 * `get_meeting_details`, `get_upcoming_meetings`) on a request-scoped McpServer.
 */
export function registerMeetingTools(
  server: McpServer,
  ctx: AuthenticatedMcpContext,
  options: RegisterMeetingToolsOptions = {}
): void {
  // 1. schedule_meeting
  server.registerTool(
    'schedule_meeting',
    {
      title: 'Schedule Consultation Meeting',
      description:
        'Client-only tool to schedule a consultation meeting for a proposal, advancing submitted/under_review proposals to interviewing and sending notifications/emails. Call without confirmationToken first to obtain a preview and confirmationToken, show it to the user, and call again with confirmationToken after explicit user confirmation.',
      inputSchema: ScheduleMeetingToolInputSchema,
      annotations: WRITE_ANNOTATIONS,
    },
    async (rawArgs) => {
      const { confirmationToken, ...meetingInput } = rawArgs;
      const parsed = ScheduleMeetingParamsSchema.safeParse(meetingInput);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const input = parsed.data;
      const payloadHash = computeCanonicalPayloadHash(input);

      if (!confirmationToken) {
        const { data: proposal, error: propErr } = await ctx.supabase
          .from('proposals')
          .select('id, job_id, status')
          .eq('id', input.proposalId)
          .maybeSingle();

        if (propErr) {
          return toolError('DATABASE_ERROR', propErr.message);
        }
        if (!proposal) {
          return toolError('NOT_FOUND', 'Proposal not found or not accessible.');
        }

        const { data: job } = await ctx.supabase
          .from('jobs')
          .select('id, title, client_id, company_id')
          .eq('id', proposal.job_id)
          .maybeSingle();

        if (!job) {
          return toolError('NOT_FOUND', 'Parent job not found.');
        }

        let isAuthorized = job.client_id === ctx.userId;
        if (!isAuthorized && job.company_id) {
          const { data: member } = await ctx.supabase
            .from('company_members')
            .select('role')
            .eq('company_id', job.company_id)
            .eq('user_id', ctx.userId)
            .maybeSingle();
          if (
            member &&
            ['owner', 'admin', 'hiring_manager'].includes(String(member.role))
          ) {
            isAuthorized = true;
          }
        }

        if (!isAuthorized) {
          return toolError(
            'FORBIDDEN',
            'Only the job owner or an authorized company hiring manager can schedule a meeting.'
          );
        }

        const { token, expiresAt } = createSignedConfirmationToken(
          {
            userId: ctx.userId,
            oauthClientId: ctx.clientId,
            toolName: 'schedule_meeting',
            payloadHash,
          },
          options.confirmationSecret
        );

        return toolSuccess({
          confirmationRequired: true,
          action: 'schedule_meeting',
          message:
            'Show this meeting preview to the user and ask for explicit confirmation before calling schedule_meeting again with confirmationToken.',
          preview: {
            proposalId: input.proposalId,
            jobTitle: job.title,
            topic: input.topic,
            date: input.date,
            time: input.time,
            timezone: input.timezone ?? null,
            durationMinutes: input.durationMinutes,
            platform: input.platform,
            meetingLink: input.meetingLink ?? null,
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
          toolName: 'schedule_meeting',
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

      const result = await scheduleMeetingWithClient(
        ctx.supabase,
        ctx.userId,
        input,
        {
          organizerEmail: ctx.email,
          emailDispatcher: options.emailDispatcher ?? dispatchMeetingEmailsSafely,
        }
      );
      if (!result.success || !result.meeting) {
        return toolError(
          result.code || 'MEETING_SCHEDULE_FAILED',
          result.error || 'Failed to schedule meeting.'
        );
      }

      logToolAudit({
        tool: 'schedule_meeting',
        userId: ctx.userId,
        clientId: ctx.clientId,
        targetId: result.meeting.meetingId,
        action: 'scheduled_meeting',
      });

      return toolSuccess({
        scheduled: true,
        meetingId: result.meeting.meetingId,
        status: result.meeting.status,
        proposalStatus: result.proposalStatus,
        notificationCreated: result.notificationCreated,
        emailDelivery: result.emailDelivery,
        meeting: result.meeting,
      });
    }
  );

  // 2. get_meeting_details
  server.registerTool(
    'get_meeting_details',
    {
      title: 'Get Meeting Details',
      description:
        'Retrieves details for a single scheduled consultation meeting in which the authenticated user is a participant.',
      inputSchema: GetMeetingDetailsParamsSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (rawArgs) => {
      const parsed = GetMeetingDetailsParamsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const result = await getMeetingDetailsWithClient(
        ctx.supabase,
        ctx.userId,
        parsed.data.meetingId
      );
      if (!result.success || !result.meeting) {
        return toolError(
          result.code || 'NOT_FOUND',
          result.error || 'Meeting not found.'
        );
      }

      return toolSuccess({ meeting: result.meeting });
    }
  );

  // 3. get_upcoming_meetings
  server.registerTool(
    'get_upcoming_meetings',
    {
      title: 'Get Upcoming Meetings',
      description:
        'Lists upcoming scheduled consultation meetings involving the authenticated user, sorted chronologically with optional date filters and pagination.',
      inputSchema: GetUpcomingMeetingsParamsSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (rawArgs) => {
      const parsed = GetUpcomingMeetingsParamsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const result = await getUpcomingMeetingsWithClient(
        ctx.supabase,
        ctx.userId,
        parsed.data
      );
      if (!result.success) {
        return toolError(
          result.code || 'MEETINGS_FETCH_FAILED',
          result.error || 'Failed to load upcoming meetings.'
        );
      }

      return toolSuccess({
        meetings: result.meetings,
        total: result.total,
        page: result.page,
        limit: result.limit,
      });
    }
  );
}
