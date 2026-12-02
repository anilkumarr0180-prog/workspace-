import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { getMyAccountWithClient } from '../../../../lib/domain/account.ts';
import { getEditableProfileWithClient } from '../../../../lib/domain/profile.ts';
import {
  searchJobsWithClient,
  getJobByIdWithClient,
  getJobViewerContext,
} from '../../../../lib/domain/jobs.ts';
import { getContractsForUser } from '../../../../lib/domain/contracts.ts';
import type { AuthenticatedMcpContext } from '../auth.ts';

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

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/**
 * Registers the 5 initial Phase 1 read-only tools on a request-scoped McpServer.
 * All queries execute through `ctx.supabase` (user-scoped JWT) and `ctx.userId`.
 */
export function registerReadOnlyTools(
  server: McpServer,
  ctx: AuthenticatedMcpContext
): void {
  // 1. get_my_account
  server.registerTool(
    'get_my_account',
    {
      title: 'Get My Workspace Account',
      description:
        'Returns the authenticated user account summary, active mode (freelancer or client), capabilities, and company memberships.',
      inputSchema: z.object({}),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async () => {
      const result = await getMyAccountWithClient(ctx.supabase, {
        id: ctx.userId,
        email: ctx.email,
      });

      if (!result.success || !result.account) {
        return toolError(
          result.code || 'ACCOUNT_FETCH_FAILED',
          result.error || 'Failed to load account.'
        );
      }

      return toolSuccess({ account: result.account });
    }
  );

  // 2. search_jobs
  server.registerTool(
    'search_jobs',
    {
      title: 'Search Workspace Jobs',
      description:
        'Searches published freelance jobs on Workspace by keyword, category, project type, experience level, and minimum budget.',
      inputSchema: z.object({
        query: z.string().max(200).optional().describe('Search keywords in title or description'),
        category: z.string().max(100).optional().describe('Category name or slug'),
        projectType: z
          .enum(['fixed', 'hourly', 'all'])
          .optional()
          .describe('Filter by fixed or hourly project type'),
        experienceLevel: z
          .enum(['entry', 'intermediate', 'expert', 'all'])
          .optional()
          .describe('Filter by required experience level'),
        minBudget: z.number().min(0).optional().describe('Minimum budget filter'),
        sortBy: z
          .enum(['newest', 'budget_high', 'proposals_low'])
          .optional()
          .describe('Sort order'),
        page: z.number().int().min(1).optional().default(1).describe('Page number (>= 1)'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .default(20)
          .describe('Results per page (1-50)'),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      const result = await searchJobsWithClient(
        ctx.supabase,
        {
          query: args.query,
          category: args.category,
          projectType: args.projectType,
          experienceLevel: args.experienceLevel,
          minBudget: args.minBudget,
          sortBy: args.sortBy,
          page: args.page,
          limit: args.limit,
        },
        { allowFallback: false }
      );

      if (result.error) {
        return toolError('JOB_SEARCH_FAILED', result.error);
      }

      return toolSuccess({
        jobs: result.jobs,
        total: result.total,
        page: result.page,
        limit: result.limit,
      });
    }
  );

  // 3. get_job_details
  server.registerTool(
    'get_job_details',
    {
      title: 'Get Job Details',
      description:
        'Fetches full details for a single Workspace job by UUID, along with whether the authenticated user owns the job or has already applied.',
      inputSchema: z.object({
        jobId: z.string().uuid().describe('UUID of the job'),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ jobId }) => {
      const result = await getJobByIdWithClient(ctx.supabase, jobId, {
        allowFallback: false,
      });

      if (result.error) {
        return toolError('JOB_FETCH_FAILED', result.error);
      }
      if (!result.job) {
        return toolError('NOT_FOUND', 'Job not found or not accessible.');
      }

      const viewerContext = await getJobViewerContext(
        ctx.supabase,
        jobId,
        ctx.userId,
        result.job.client?.id
      );

      return toolSuccess({
        job: result.job,
        viewerContext,
      });
    }
  );

  // 4. get_my_profile
  server.registerTool(
    'get_my_profile',
    {
      title: 'Get My Workspace Profile',
      description:
        'Returns the authenticated user profile, skills, hourly rate, bio, and linked company details.',
      inputSchema: z.object({}),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async () => {
      const result = await getEditableProfileWithClient(ctx.supabase, ctx.userId);
      if (!result.success || !result.profile) {
        return toolError(
          'PROFILE_FETCH_FAILED',
          result.error || 'Failed to load profile.'
        );
      }

      return toolSuccess({ profile: result.profile });
    }
  );

  // 5. get_my_contracts
  server.registerTool(
    'get_my_contracts',
    {
      title: 'Get My Contracts',
      description:
        'Lists Workspace contracts where the authenticated user is the freelancer, client, or authorized company member.',
      inputSchema: z.object({
        as: z
          .enum(['freelancer', 'client'])
          .optional()
          .describe('Optional role perspective filter'),
        status: z
          .enum([
            'pending_offer',
            'active',
            'paused',
            'completed',
            'cancelled',
            'declined',
          ])
          .optional()
          .describe('Optional contract status filter'),
        jobId: z.string().uuid().optional().describe('Optional job UUID filter'),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      const result = await getContractsForUser(ctx.supabase, ctx.userId, {
        as: args.as,
        status: args.status,
        jobId: args.jobId,
      });

      if (!result.success) {
        return toolError(
          result.code || 'CONTRACTS_FETCH_FAILED',
          result.error || 'Failed to load contracts.'
        );
      }

      return toolSuccess({
        contracts: result.contracts,
        total: result.total,
      });
    }
  );
}
