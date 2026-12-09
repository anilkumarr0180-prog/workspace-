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
  GetJobApplicantsParamsSchema,
  GetProposalDetailsParamsSchema,
  ListProposalsParamsSchema,
  RejectProposalParamsSchema,
  SaveProposalNotesParamsSchema,
  ShortlistFreelancerParamsSchema,
  SubmitProposalParamsSchema,
  UpdateProposalStageParamsSchema,
  WithdrawProposalParamsSchema,
  declineProposalWithClient,
  getJobApplicantsWithClient,
  getProposalByIdWithClient,
  listProposalsWithClient,
  saveProposalNotesWithClient,
  shortlistProposalWithClient,
  submitProposalWithClient,
  updateProposalStageWithClient,
  withdrawProposalWithClient,
} from '../../../../lib/domain/proposal-management.ts';
import {
  AcceptContractOfferParamsSchema,
  CreateContractOfferParamsSchema,
  DeclineContractOfferParamsSchema,
  acceptContractOfferWithClient,
  createContractOfferWithClient,
  declineContractOfferWithClient,
} from '../../../../lib/domain/hiring-management.ts';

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

export interface RegisterProposalToolsOptions {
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

const SubmitProposalToolInputSchema = SubmitProposalParamsSchema.extend({
  confirmationToken: confirmationTokenField,
}).strict();

const WithdrawProposalToolInputSchema = WithdrawProposalParamsSchema.extend({
  confirmationToken: confirmationTokenField,
}).strict();

const RejectProposalToolInputSchema = RejectProposalParamsSchema.extend({
  confirmationToken: confirmationTokenField,
}).strict();

const CreateContractOfferToolInputSchema = CreateContractOfferParamsSchema.extend({
  confirmationToken: confirmationTokenField,
}).strict();

const AcceptContractOfferToolInputSchema = AcceptContractOfferParamsSchema.extend({
  confirmationToken: confirmationTokenField,
}).strict();

const DeclineContractOfferToolInputSchema = DeclineContractOfferParamsSchema.extend({
  confirmationToken: confirmationTokenField,
}).strict();

/**
 * Registers the 12 Release 2 Proposal Management & Freelancer Hiring tools
 * on a request-scoped McpServer.
 */
export function registerProposalTools(
  server: McpServer,
  ctx: AuthenticatedMcpContext,
  options: RegisterProposalToolsOptions = {}
): void {
  // 1. submit_proposal
  server.registerTool(
    'submit_proposal',
    {
      title: 'Submit Job Proposal',
      description:
        'Submits a freelancer proposal for a published Workspace job using a two-step confirmation flow. Call without confirmationToken first to obtain a preview and confirmationToken, show it to the user, and call again with confirmationToken after explicit user confirmation.',
      inputSchema: SubmitProposalToolInputSchema,
      annotations: WRITE_ANNOTATIONS,
    },
    async (rawArgs) => {
      const { confirmationToken, ...proposalInput } = rawArgs;
      const parsed = SubmitProposalParamsSchema.safeParse(proposalInput);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const input = parsed.data;
      const payloadHash = computeCanonicalPayloadHash(input);

      if (!confirmationToken) {
        const { data: jobRow, error: jobErr } = await ctx.supabase
          .from('jobs')
          .select('id, title, status')
          .eq('id', input.jobId)
          .maybeSingle();

        if (jobErr) {
          return toolError('DATABASE_ERROR', jobErr.message);
        }
        if (!jobRow) {
          return toolError('NOT_FOUND', 'Target job not found or not accessible.');
        }
        if (jobRow.status !== 'published') {
          return toolError(
            'JOB_NOT_PUBLISHED',
            `Cannot submit proposal: job is currently "${jobRow.status}".`
          );
        }

        const { token, expiresAt } = createSignedConfirmationToken(
          {
            userId: ctx.userId,
            oauthClientId: ctx.clientId,
            toolName: 'submit_proposal',
            payloadHash,
          },
          options.confirmationSecret
        );

        return toolSuccess({
          confirmationRequired: true,
          action: 'submit_proposal',
          message:
            'Show this proposal preview to the user and ask for explicit confirmation before calling submit_proposal again with confirmationToken.',
          preview: {
            jobId: input.jobId,
            jobTitle: jobRow.title,
            bidAmount: input.bidAmount,
            rateType: input.rateType,
            deliveryDays: input.deliveryDays ?? null,
            coverLetterExcerpt:
              input.coverLetter.length > 240
                ? `${input.coverLetter.slice(0, 240)}...`
                : input.coverLetter,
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
          toolName: 'submit_proposal',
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

      const result = await submitProposalWithClient(ctx.supabase, ctx.userId, input);
      if (!result.success || !result.proposal) {
        return toolError(
          result.code || 'PROPOSAL_SUBMIT_FAILED',
          result.error || 'Failed to submit proposal.'
        );
      }

      logToolAudit({
        tool: 'submit_proposal',
        userId: ctx.userId,
        clientId: ctx.clientId,
        targetId: result.proposal.id,
        action: 'submitted_proposal',
        status: result.proposal.status,
      });

      return toolSuccess({
        submitted: true,
        proposal: result.proposal,
      });
    }
  );

  // 2. list_my_proposals
  server.registerTool(
    'list_my_proposals',
    {
      title: 'List My Proposals',
      description:
        'Lists proposals for the authenticated user (as a freelancer viewing submitted proposals, or as a client viewing proposals across their jobs) with status, shortlist, and pipeline filters.',
      inputSchema: ListProposalsParamsSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (rawArgs) => {
      const parsed = ListProposalsParamsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const result = await listProposalsWithClient(
        ctx.supabase,
        ctx.userId,
        parsed.data
      );
      if (!result.success) {
        return toolError(
          result.code || 'PROPOSALS_FETCH_FAILED',
          result.error || 'Failed to load proposals.'
        );
      }

      return toolSuccess({
        proposals: result.proposals,
        total: result.total,
        page: result.page,
        limit: result.limit,
      });
    }
  );

  // 3. get_proposal_details
  server.registerTool(
    'get_proposal_details',
    {
      title: 'Get Proposal Details',
      description:
        'Fetches full details for a single proposal by UUID, including freelancer public profile, linked contract status, and role-appropriate evaluation fields.',
      inputSchema: GetProposalDetailsParamsSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (rawArgs) => {
      const parsed = GetProposalDetailsParamsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const result = await getProposalByIdWithClient(
        ctx.supabase,
        ctx.userId,
        parsed.data.proposalId
      );
      if (!result.success || !result.proposal) {
        return toolError(
          result.code || 'NOT_FOUND',
          result.error || 'Proposal not found.'
        );
      }

      return toolSuccess({
        proposal: result.proposal,
        viewerRole: result.viewerRole,
      });
    }
  );

  // 4. get_job_applicants
  server.registerTool(
    'get_job_applicants',
    {
      title: 'Get Job Applicants',
      description:
        'Client-only tool that lists applicants and their proposals for a specific job owned or managed by the authenticated user.',
      inputSchema: GetJobApplicantsParamsSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (rawArgs) => {
      const parsed = GetJobApplicantsParamsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const result = await getJobApplicantsWithClient(
        ctx.supabase,
        ctx.userId,
        parsed.data
      );
      if (!result.success) {
        return toolError(
          result.code || 'APPLICANTS_FETCH_FAILED',
          result.error || 'Failed to load job applicants.'
        );
      }

      return toolSuccess({
        proposals: result.proposals,
        total: result.total,
        page: result.page,
        limit: result.limit,
      });
    }
  );

  // 5. withdraw_proposal
  server.registerTool(
    'withdraw_proposal',
    {
      title: 'Withdraw Proposal',
      description:
        'Freelancer-only tool to withdraw an active proposal (terminal action). Call without confirmationToken first to obtain a preview and confirmationToken, ask the user to confirm, then call again with confirmationToken.',
      inputSchema: WithdrawProposalToolInputSchema,
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    async (rawArgs) => {
      const { confirmationToken, ...withdrawInput } = rawArgs;
      const parsed = WithdrawProposalParamsSchema.safeParse(withdrawInput);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const input = parsed.data;
      const payloadHash = computeCanonicalPayloadHash(input);

      if (!confirmationToken) {
        const lookup = await getProposalByIdWithClient(
          ctx.supabase,
          ctx.userId,
          input.proposalId
        );
        if (!lookup.success || !lookup.proposal) {
          return toolError(
            lookup.code || 'NOT_FOUND',
            lookup.error || 'Proposal not found or not accessible.'
          );
        }
        if (lookup.viewerRole !== 'freelancer') {
          return toolError(
            'FORBIDDEN',
            'Only the freelancer who submitted this proposal can withdraw it.'
          );
        }

        const { token, expiresAt } = createSignedConfirmationToken(
          {
            userId: ctx.userId,
            oauthClientId: ctx.clientId,
            toolName: 'withdraw_proposal',
            payloadHash,
          },
          options.confirmationSecret
        );

        return toolSuccess({
          confirmationRequired: true,
          action: 'withdraw_proposal',
          message:
            'Explain that withdrawing a proposal is permanent and ask for confirmation before calling withdraw_proposal again with confirmationToken.',
          preview: {
            proposalId: input.proposalId,
            jobId: lookup.proposal.jobId,
            jobTitle: lookup.proposal.jobTitle ?? null,
            currentStatus: lookup.proposal.status,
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
          toolName: 'withdraw_proposal',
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

      const result = await withdrawProposalWithClient(
        ctx.supabase,
        ctx.userId,
        input.proposalId
      );
      if (!result.success || !result.proposal) {
        return toolError(
          result.code || 'PROPOSAL_WITHDRAW_FAILED',
          result.error || 'Failed to withdraw proposal.'
        );
      }

      logToolAudit({
        tool: 'withdraw_proposal',
        userId: ctx.userId,
        clientId: ctx.clientId,
        targetId: result.proposal.id,
        action: 'withdrew_proposal',
        status: result.proposal.status,
      });

      return toolSuccess({
        withdrawn: true,
        proposal: result.proposal,
      });
    }
  );

  // 6. shortlist_freelancer
  server.registerTool(
    'shortlist_freelancer',
    {
      title: 'Shortlist Freelancer Proposal',
      description:
        'Client-only tool to shortlist or unshortlist a candidate proposal for a job.',
      inputSchema: ShortlistFreelancerParamsSchema,
      annotations: WRITE_ANNOTATIONS,
    },
    async (rawArgs) => {
      const parsed = ShortlistFreelancerParamsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const result = await shortlistProposalWithClient(
        ctx.supabase,
        ctx.userId,
        parsed.data.proposalId,
        parsed.data.isShortlisted
      );
      if (!result.success) {
        return toolError(
          result.code || 'SHORTLIST_FAILED',
          result.error || 'Failed to update shortlist status.'
        );
      }

      logToolAudit({
        tool: 'shortlist_freelancer',
        userId: ctx.userId,
        clientId: ctx.clientId,
        targetId: parsed.data.proposalId,
        action: parsed.data.isShortlisted ? 'shortlisted' : 'unshortlisted',
      });

      return toolSuccess({
        updated: true,
        proposalId: result.proposalId,
        isShortlisted: result.isShortlisted,
      });
    }
  );

  // 7. update_proposal_stage
  server.registerTool(
    'update_proposal_stage',
    {
      title: 'Update Proposal Review Stage',
      description:
        'Client-only tool to advance an active proposal to "under_review" or "interviewing".',
      inputSchema: UpdateProposalStageParamsSchema,
      annotations: WRITE_ANNOTATIONS,
    },
    async (rawArgs) => {
      const parsed = UpdateProposalStageParamsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const result = await updateProposalStageWithClient(
        ctx.supabase,
        ctx.userId,
        parsed.data.proposalId,
        parsed.data.targetStage
      );
      if (!result.success || !result.proposal) {
        return toolError(
          result.code || 'STAGE_UPDATE_FAILED',
          result.error || 'Failed to update proposal stage.'
        );
      }

      logToolAudit({
        tool: 'update_proposal_stage',
        userId: ctx.userId,
        clientId: ctx.clientId,
        targetId: result.proposal.id,
        action: 'updated_stage',
        status: result.proposal.status,
      });

      return toolSuccess({
        updated: true,
        proposal: result.proposal,
      });
    }
  );

  // 8. reject_proposal
  server.registerTool(
    'reject_proposal',
    {
      title: 'Reject Proposal',
      description:
        'Client-only tool to permanently reject/decline a candidate proposal with an optional reason. Call without confirmationToken first to obtain a preview and confirmationToken, ask the user to confirm, then call again with confirmationToken.',
      inputSchema: RejectProposalToolInputSchema,
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    async (rawArgs) => {
      const { confirmationToken, ...rejectInput } = rawArgs;
      const parsed = RejectProposalParamsSchema.safeParse(rejectInput);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const input = parsed.data;
      const payloadHash = computeCanonicalPayloadHash(input);

      if (!confirmationToken) {
        const lookup = await getProposalByIdWithClient(
          ctx.supabase,
          ctx.userId,
          input.proposalId
        );
        if (!lookup.success || !lookup.proposal) {
          return toolError(
            lookup.code || 'NOT_FOUND',
            lookup.error || 'Proposal not found or not accessible.'
          );
        }
        if (lookup.viewerRole !== 'client') {
          return toolError(
            'FORBIDDEN',
            'Only client managers can reject proposals.'
          );
        }

        const { token, expiresAt } = createSignedConfirmationToken(
          {
            userId: ctx.userId,
            oauthClientId: ctx.clientId,
            toolName: 'reject_proposal',
            payloadHash,
          },
          options.confirmationSecret
        );

        return toolSuccess({
          confirmationRequired: true,
          action: 'reject_proposal',
          message:
            'Confirm with the user before permanently rejecting this proposal, then call reject_proposal again with confirmationToken.',
          preview: {
            proposalId: input.proposalId,
            jobTitle: lookup.proposal.jobTitle ?? null,
            freelancerName: lookup.proposal.freelancer?.fullName ?? null,
            reason: input.reason ?? null,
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
          toolName: 'reject_proposal',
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

      const result = await declineProposalWithClient(
        ctx.supabase,
        ctx.userId,
        input.proposalId,
        input.reason
      );
      if (!result.success) {
        return toolError(
          result.code || 'PROPOSAL_REJECT_FAILED',
          result.error || 'Failed to reject proposal.'
        );
      }

      logToolAudit({
        tool: 'reject_proposal',
        userId: ctx.userId,
        clientId: ctx.clientId,
        targetId: input.proposalId,
        action: 'rejected_proposal',
        status: 'rejected',
      });

      return toolSuccess({
        rejected: true,
        proposalId: result.proposalId,
        status: result.status,
        declinedReason: result.declinedReason ?? null,
      });
    }
  );

  // 9. save_proposal_notes
  server.registerTool(
    'save_proposal_notes',
    {
      title: 'Save Candidate Notes',
      description:
        'Client-only tool to save private internal evaluation notes on a proposal.',
      inputSchema: SaveProposalNotesParamsSchema,
      annotations: WRITE_ANNOTATIONS,
    },
    async (rawArgs) => {
      const parsed = SaveProposalNotesParamsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const result = await saveProposalNotesWithClient(
        ctx.supabase,
        ctx.userId,
        parsed.data.proposalId,
        parsed.data.notes
      );
      if (!result.success) {
        return toolError(
          result.code || 'NOTES_SAVE_FAILED',
          result.error || 'Failed to save proposal notes.'
        );
      }

      logToolAudit({
        tool: 'save_proposal_notes',
        userId: ctx.userId,
        clientId: ctx.clientId,
        targetId: parsed.data.proposalId,
        action: 'saved_notes',
      });

      return toolSuccess({
        saved: true,
        proposalId: result.proposalId,
        clientNotes: result.clientNotes,
      });
    }
  );

  // 10. create_contract_offer
  server.registerTool(
    'create_contract_offer',
    {
      title: 'Send Contract Offer',
      description:
        'Client-only tool to send a formal hourly or fixed-price contract offer to a freelancer for a proposal. Call without confirmationToken first to obtain a preview and confirmationToken, show the offer terms to the user, and call again with confirmationToken after explicit user confirmation.',
      inputSchema: CreateContractOfferToolInputSchema,
      annotations: WRITE_ANNOTATIONS,
    },
    async (rawArgs) => {
      const { confirmationToken, ...offerInput } = rawArgs;
      const parsed = CreateContractOfferParamsSchema.safeParse(offerInput);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const input = parsed.data;
      if (input.contractType === 'hourly' && (!input.hourlyRate || input.hourlyRate <= 0)) {
        return toolError(
          'VALIDATION_ERROR',
          'Hourly contract offers require a positive hourlyRate.'
        );
      }
      if (input.contractType === 'fixed' && (!input.fixedPrice || input.fixedPrice <= 0)) {
        return toolError(
          'VALIDATION_ERROR',
          'Fixed-price contract offers require a positive fixedPrice.'
        );
      }

      const payloadHash = computeCanonicalPayloadHash(input);

      if (!confirmationToken) {
        const lookup = await getProposalByIdWithClient(
          ctx.supabase,
          ctx.userId,
          input.proposalId
        );
        if (!lookup.success || !lookup.proposal) {
          return toolError(
            lookup.code || 'NOT_FOUND',
            lookup.error || 'Proposal not found or not accessible.'
          );
        }
        if (lookup.viewerRole !== 'client') {
          return toolError(
            'FORBIDDEN',
            'Only the job owner or an authorized company hiring manager can send a contract offer.'
          );
        }

        const { token, expiresAt } = createSignedConfirmationToken(
          {
            userId: ctx.userId,
            oauthClientId: ctx.clientId,
            toolName: 'create_contract_offer',
            payloadHash,
          },
          options.confirmationSecret
        );

        return toolSuccess({
          confirmationRequired: true,
          action: 'create_contract_offer',
          message:
            'Present these contract offer terms to the user and ask for explicit confirmation before calling create_contract_offer again with confirmationToken.',
          preview: {
            proposalId: input.proposalId,
            jobTitle: lookup.proposal.jobTitle ?? null,
            freelancerName: lookup.proposal.freelancer?.fullName ?? null,
            contractType: input.contractType,
            title: input.title ?? lookup.proposal.jobTitle ?? null,
            hourlyRate: input.contractType === 'hourly' ? input.hourlyRate : null,
            fixedPrice: input.contractType === 'fixed' ? input.fixedPrice : null,
            weeklyHourLimit:
              input.contractType === 'hourly' ? (input.weeklyHourLimit ?? 40) : null,
            allowManualTime: input.allowManualTime ?? true,
            offerMessage: input.offerMessage ?? null,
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
          toolName: 'create_contract_offer',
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

      const result = await createContractOfferWithClient(
        ctx.supabase,
        ctx.userId,
        input
      );
      if (!result.success || !result.contractId) {
        return toolError(
          result.code || 'CONTRACT_OFFER_FAILED',
          result.error || 'Failed to create contract offer.'
        );
      }

      logToolAudit({
        tool: 'create_contract_offer',
        userId: ctx.userId,
        clientId: ctx.clientId,
        targetId: result.contractId,
        action: 'created_contract_offer',
        status: result.status || 'pending_offer',
      });

      return toolSuccess({
        created: true,
        contractId: result.contractId,
        status: result.status || 'pending_offer',
        contract: result.contract ?? null,
      });
    }
  );

  // 11. accept_contract_offer
  server.registerTool(
    'accept_contract_offer',
    {
      title: 'Accept Contract Offer',
      description:
        'Freelancer-only tool to accept a pending contract offer and activate the contract. Call without confirmationToken first to obtain a preview and confirmationToken, ask the user to confirm, then call again with confirmationToken.',
      inputSchema: AcceptContractOfferToolInputSchema,
      annotations: WRITE_ANNOTATIONS,
    },
    async (rawArgs) => {
      const { confirmationToken, ...acceptInput } = rawArgs;
      const parsed = AcceptContractOfferParamsSchema.safeParse(acceptInput);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const input = parsed.data;
      const payloadHash = computeCanonicalPayloadHash(input);

      if (!confirmationToken) {
        const { data: contract } = await ctx.supabase
          .from('contracts')
          .select('id, title, contract_type, hourly_rate, fixed_price, status, freelancer_id')
          .eq('id', input.contractId)
          .maybeSingle();

        if (!contract) {
          return toolError('NOT_FOUND', 'Contract offer not found or not accessible.');
        }
        if (contract.freelancer_id !== ctx.userId) {
          return toolError(
            'FORBIDDEN',
            'Only the invited freelancer can accept this contract offer.'
          );
        }

        const { token, expiresAt } = createSignedConfirmationToken(
          {
            userId: ctx.userId,
            oauthClientId: ctx.clientId,
            toolName: 'accept_contract_offer',
            payloadHash,
          },
          options.confirmationSecret
        );

        return toolSuccess({
          confirmationRequired: true,
          action: 'accept_contract_offer',
          message:
            'Present the contract offer details to the user and ask for explicit confirmation before calling accept_contract_offer again with confirmationToken.',
          preview: {
            contractId: contract.id,
            title: contract.title,
            contractType: contract.contract_type,
            hourlyRate: contract.hourly_rate,
            fixedPrice: contract.fixed_price,
            currentStatus: contract.status,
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
          toolName: 'accept_contract_offer',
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

      const result = await acceptContractOfferWithClient(
        ctx.supabase,
        ctx.userId,
        input.contractId
      );
      if (!result.success) {
        return toolError(
          result.code || 'OFFER_ACCEPT_FAILED',
          result.error || 'Failed to accept contract offer.'
        );
      }

      logToolAudit({
        tool: 'accept_contract_offer',
        userId: ctx.userId,
        clientId: ctx.clientId,
        targetId: input.contractId,
        action: 'accepted_contract_offer',
        status: result.status || 'active',
      });

      return toolSuccess({
        accepted: true,
        contractId: result.contractId,
        status: result.status || 'active',
        contract: result.contract ?? null,
      });
    }
  );

  // 12. decline_contract_offer
  server.registerTool(
    'decline_contract_offer',
    {
      title: 'Decline Contract Offer',
      description:
        'Freelancer-only tool to decline a pending contract offer with an optional reason. Call without confirmationToken first to obtain a preview and confirmationToken, ask the user to confirm, then call again with confirmationToken.',
      inputSchema: DeclineContractOfferToolInputSchema,
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    async (rawArgs) => {
      const { confirmationToken, ...declineInput } = rawArgs;
      const parsed = DeclineContractOfferParamsSchema.safeParse(declineInput);
      if (!parsed.success) {
        return toolError(
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => i.message).join(' ')
        );
      }

      const input = parsed.data;
      const payloadHash = computeCanonicalPayloadHash(input);

      if (!confirmationToken) {
        const { data: contract } = await ctx.supabase
          .from('contracts')
          .select('id, title, status, freelancer_id')
          .eq('id', input.contractId)
          .maybeSingle();

        if (!contract) {
          return toolError('NOT_FOUND', 'Contract offer not found or not accessible.');
        }
        if (contract.freelancer_id !== ctx.userId) {
          return toolError(
            'FORBIDDEN',
            'Only the invited freelancer can decline this contract offer.'
          );
        }

        const { token, expiresAt } = createSignedConfirmationToken(
          {
            userId: ctx.userId,
            oauthClientId: ctx.clientId,
            toolName: 'decline_contract_offer',
            payloadHash,
          },
          options.confirmationSecret
        );

        return toolSuccess({
          confirmationRequired: true,
          action: 'decline_contract_offer',
          message:
            'Confirm with the user before declining this contract offer, then call decline_contract_offer again with confirmationToken.',
          preview: {
            contractId: contract.id,
            title: contract.title,
            currentStatus: contract.status,
            reason: input.reason ?? null,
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
          toolName: 'decline_contract_offer',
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

      const result = await declineContractOfferWithClient(
        ctx.supabase,
        ctx.userId,
        input.contractId,
        input.reason
      );
      if (!result.success) {
        return toolError(
          result.code || 'OFFER_DECLINE_FAILED',
          result.error || 'Failed to decline contract offer.'
        );
      }

      logToolAudit({
        tool: 'decline_contract_offer',
        userId: ctx.userId,
        clientId: ctx.clientId,
        targetId: input.contractId,
        action: 'declined_contract_offer',
        status: result.status || 'declined',
      });

      return toolSuccess({
        declined: true,
        contractId: result.contractId,
        status: result.status || 'declined',
        contract: result.contract ?? null,
      });
    }
  );
}
