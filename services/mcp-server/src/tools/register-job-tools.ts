import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { AuthenticatedMcpContext } from '../auth.ts';
import {
  CloseJobParamsSchema,
  CreateJobParamsSchema,
  ListMyJobsParamsSchema,
  UpdateJobParamsSchema,
  closeJobWithClient,
  createJobWithClient,
  listMyJobsWithClient,
  updateJobWithClient,
  validateJobBudgetAndStatus,
  verifyClientHiringPermission,
} from '../../../../lib/domain/job-management.ts';
import {
  computeCanonicalPayloadHash,
  createSignedConfirmationToken,
  verifyAndConsumeConfirmationToken,
  type InMemoryConsumedTokenStore,
} from '../../../../lib/domain/confirmation.ts';
import { getJobByIdWithClient } from '../../../../lib/domain/jobs.ts';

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
  jobId: string;
  action: string;
  status?: string;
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

const CREATE_UPDATE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const CLOSE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;

export interface RegisterJobToolsOptions {
  confirmationSecret?: string;
  consumedTokenStore?: InMemoryConsumedTokenStore;
}

const CreateJobToolInputSchema = CreateJobParamsSchema.extend({
  confirmationToken: z
    .string()
    .min(10)
    .optional()
    .describe(
      'Single-use server confirmation token returned by the preview step when publishing a job.'
    ),
}).strict();

const UpdateJobToolInputSchema = UpdateJobParamsSchema.extend({
  confirmationToken: z
    .string()
    .min(10)
    .optional()
    .describe(
      'Single-use server confirmation token returned by the preview step before applying updates.'
    ),
}).strict();

const CloseJobToolInputSchema = CloseJobParamsSchema.extend({
  confirmationToken: z
    .string()
    .min(10)
    .optional()
    .describe(
      'Single-use server confirmation token returned by the preview step before closing a job.'
    ),
}).strict();

/**
 * Registers the 4 job management tools (`create_job`, `update_job`,
 * `list_my_jobs`, `close_job`) on a request-scoped McpServer.
 */
export function registerJobTools(
  server: McpServer,
  ctx: AuthenticatedMcpContext,
  options: RegisterJobToolsOptions = {}
): void {
  // 1. create_job
  server.registerTool(
    'create_job',
    {
      title: 'Create Workspace Job',
      description:
        'Creates a draft job immediately, or prepares/publishes a live job using a server-enforced two-step confirmation flow. To publish, first call without confirmationToken to obtain a preview and confirmationToken, show the preview to the user, and call again with confirmationToken only after explicit user confirmation.',
      inputSchema: CreateJobToolInputSchema,
      annotations: CREATE_UPDATE_ANNOTATIONS,
    },
    async (rawArgs) => {
      const { confirmationToken, ...jobInput } = rawArgs;
      const parsed = CreateJobParamsSchema.safeParse(jobInput);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const input = parsed.data;
      const perm = await verifyClientHiringPermission(
        ctx.supabase,
        ctx.userId,
        input.companyId
      );
      if (!perm.allowed) {
        return toolError(
          perm.code || 'FORBIDDEN',
          perm.error || 'Client or recruiter permissions required.'
        );
      }

      const budgetCheck = validateJobBudgetAndStatus({
        title: input.title,
        description: input.description,
        projectType: input.projectType,
        fixedAmount: input.fixedAmount,
        budgetMin: input.budgetMin,
        budgetMax: input.budgetMax,
        status: input.status,
      });
      if (!budgetCheck.ok) {
        return toolError('VALIDATION_ERROR', budgetCheck.error);
      }

      if (input.status === 'published') {
        const payloadHash = computeCanonicalPayloadHash(input);

        if (!confirmationToken) {
          const { token, expiresAt } = createSignedConfirmationToken(
            {
              userId: ctx.userId,
              oauthClientId: ctx.clientId,
              toolName: 'create_job',
              payloadHash,
            },
            options.confirmationSecret
          );

          return toolSuccess({
            confirmationRequired: true,
            action: 'publish_job',
            message:
              'Show this job preview to the user and ask for explicit confirmation before calling create_job again with confirmationToken.',
            preview: {
              title: input.title,
              category: input.category || 'Default',
              projectType: input.projectType,
              budgetMin: budgetCheck.budgetMin,
              budgetMax: budgetCheck.budgetMax,
              experienceLevel: input.experienceLevel,
              duration: input.duration,
              skills: input.skills,
              status: 'published',
              descriptionExcerpt:
                input.description.length > 240
                  ? `${input.description.slice(0, 240)}...`
                  : input.description,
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
            toolName: 'create_job',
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
      }

      const result = await createJobWithClient(ctx.supabase, ctx.userId, input);
      if (!result.success || !result.job) {
        return toolError(
          result.code || 'JOB_CREATE_FAILED',
          result.error || 'Failed to create job.'
        );
      }

      logToolAudit({
        tool: 'create_job',
        userId: ctx.userId,
        clientId: ctx.clientId,
        jobId: result.job.id,
        action: input.status === 'draft' ? 'created_draft' : 'published_job',
        status: result.status || input.status,
      });

      return toolSuccess({
        created: true,
        jobId: result.job.id,
        status: result.status || input.status,
        job: result.job,
      });
    }
  );

  // 2. update_job
  server.registerTool(
    'update_job',
    {
      title: 'Update Workspace Job',
      description:
        'Updates permitted fields on an existing job owned by the authenticated user. Protected fields and closed/completed jobs cannot be modified. Call without confirmationToken first to preview the changes and obtain a confirmationToken, then call again with confirmationToken after user confirmation.',
      inputSchema: UpdateJobToolInputSchema,
      annotations: CREATE_UPDATE_ANNOTATIONS,
    },
    async (rawArgs) => {
      const { confirmationToken, ...updateInput } = rawArgs;
      const parsed = UpdateJobParamsSchema.safeParse(updateInput);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const input = parsed.data;
      const payloadHash = computeCanonicalPayloadHash(input);

      if (!confirmationToken) {
        const perm = await verifyClientHiringPermission(ctx.supabase, ctx.userId);
        if (!perm.allowed) {
          return toolError(
            perm.code || 'FORBIDDEN',
            perm.error || 'Client or recruiter permissions required.'
          );
        }

        const existingRes = await getJobByIdWithClient(
          ctx.supabase,
          input.jobId,
          { allowFallback: false }
        );
        if (!existingRes.job) {
          return toolError('NOT_FOUND', 'Job not found or not accessible.');
        }

        const { token, expiresAt } = createSignedConfirmationToken(
          {
            userId: ctx.userId,
            oauthClientId: ctx.clientId,
            toolName: 'update_job',
            payloadHash,
          },
          options.confirmationSecret
        );

        return toolSuccess({
          confirmationRequired: true,
          action: 'update_job',
          message:
            'Present the requested job changes to the user and ask for confirmation before calling update_job again with confirmationToken.',
          preview: {
            jobId: input.jobId,
            currentTitle: existingRes.job.title,
            requestedChanges: updateInput,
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
          toolName: 'update_job',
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

      const result = await updateJobWithClient(ctx.supabase, ctx.userId, input);
      if (!result.success || !result.job) {
        return toolError(
          result.code || 'JOB_UPDATE_FAILED',
          result.error || 'Failed to update job.'
        );
      }

      logToolAudit({
        tool: 'update_job',
        userId: ctx.userId,
        clientId: ctx.clientId,
        jobId: result.job.id,
        action: 'updated_job',
        status: result.status,
      });

      return toolSuccess({
        updated: true,
        status: result.status,
        job: result.job,
      });
    }
  );

  // 3. list_my_jobs
  server.registerTool(
    'list_my_jobs',
    {
      title: 'List My Workspace Jobs',
      description:
        'Lists jobs posted by the authenticated user with status filtering, sorting, and pagination.',
      inputSchema: ListMyJobsParamsSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (rawArgs) => {
      const parsed = ListMyJobsParamsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const result = await listMyJobsWithClient(
        ctx.supabase,
        ctx.userId,
        parsed.data
      );
      if (!result.success) {
        return toolError(
          result.code || 'JOB_LIST_FAILED',
          result.error || 'Failed to load your jobs.'
        );
      }

      return toolSuccess({
        jobs: result.jobs,
        total: result.total,
        page: result.page,
        limit: result.limit,
      });
    }
  );

  // 4. close_job
  server.registerTool(
    'close_job',
    {
      title: 'Close Workspace Job',
      description:
        'Closes an active or draft job owned by the authenticated user (transitions to cancelled or completed). Call without confirmationToken first to obtain a preview and confirmationToken, ask the user to confirm, then call again with confirmationToken.',
      inputSchema: CloseJobToolInputSchema,
      annotations: CLOSE_ANNOTATIONS,
    },
    async (rawArgs) => {
      const { confirmationToken, ...closeInput } = rawArgs;
      const parsed = CloseJobParamsSchema.safeParse(closeInput);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const input = parsed.data;
      const payloadHash = computeCanonicalPayloadHash(input);

      if (!confirmationToken) {
        const perm = await verifyClientHiringPermission(ctx.supabase, ctx.userId);
        if (!perm.allowed) {
          return toolError(
            perm.code || 'FORBIDDEN',
            perm.error || 'Client or recruiter permissions required.'
          );
        }

        const existingRes = await getJobByIdWithClient(
          ctx.supabase,
          input.jobId,
          { allowFallback: false }
        );
        if (!existingRes.job) {
          return toolError('NOT_FOUND', 'Job not found or not accessible.');
        }

        const { token, expiresAt } = createSignedConfirmationToken(
          {
            userId: ctx.userId,
            oauthClientId: ctx.clientId,
            toolName: 'close_job',
            payloadHash,
          },
          options.confirmationSecret
        );

        return toolSuccess({
          confirmationRequired: true,
          action: 'close_job',
          message:
            'Explain this closure to the user and ask for confirmation before calling close_job again with confirmationToken.',
          preview: {
            jobId: input.jobId,
            title: existingRes.job.title,
            targetStatus: input.targetStatus,
            reason: input.reason || null,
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
          toolName: 'close_job',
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

      const result = await closeJobWithClient(ctx.supabase, ctx.userId, input);
      if (!result.success || !result.job) {
        return toolError(
          result.code || 'JOB_CLOSE_FAILED',
          result.error || 'Failed to close job.'
        );
      }

      logToolAudit({
        tool: 'close_job',
        userId: ctx.userId,
        clientId: ctx.clientId,
        jobId: result.job.id,
        action: 'closed_job',
        status: result.status || input.targetStatus,
      });

      return toolSuccess({
        closed: true,
        previousStatus: result.previousStatus,
        status: result.status || input.targetStatus,
        job: result.job,
      });
    }
  );
}
