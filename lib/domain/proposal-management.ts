import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { getPublicProfilesMap, type PublicProfileSummary } from './public-profiles';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const HIRING_COMPANY_ROLES = new Set(['owner', 'admin', 'hiring_manager']);

export const ProposalRateTypeEnum = z.enum(['fixed', 'hourly']);
export const ProposalStatusEnum = z.enum([
  'submitted',
  'under_review',
  'interviewing',
  'accepted',
  'rejected',
  'withdrawn',
]);
export const ProposalStageTargetEnum = z.enum(['under_review', 'interviewing']);
export const PipelineTabEnum = z.enum(['all', 'shortlisted', 'interviewing', 'archived']);

export const SubmitProposalParamsSchema = z
  .object({
    jobId: z.string().uuid('Target job ID must be a valid UUID.'),
    bidAmount: z.number().positive('Bid amount must be greater than 0.').max(10_000_000),
    rateType: ProposalRateTypeEnum,
    deliveryDays: z
      .number()
      .int('Delivery days must be a whole number.')
      .positive('Delivery days must be greater than 0.')
      .max(3650)
      .optional(),
    coverLetter: z
      .string()
      .trim()
      .min(50, 'Cover letter must be at least 50 characters.')
      .max(10_000, 'Cover letter must not exceed 10,000 characters.'),
  })
  .strict();

export const ListProposalsParamsSchema = z
  .object({
    as: z.enum(['freelancer', 'client']).optional(),
    jobId: z.string().uuid('Invalid job ID.').optional(),
    status: z
      .enum([
        'submitted',
        'under_review',
        'interviewing',
        'accepted',
        'rejected',
        'withdrawn',
        'all',
      ])
      .optional()
      .default('all'),
    isShortlisted: z.boolean().optional(),
    pipelineTab: PipelineTabEnum.optional().default('all'),
    page: z.number().int().min(1).optional().default(1),
    limit: z.number().int().min(1).max(50).optional().default(20),
  })
  .strict();

export const GetProposalDetailsParamsSchema = z
  .object({
    proposalId: z.string().uuid('Invalid proposal ID.'),
  })
  .strict();

export const GetJobApplicantsParamsSchema = z
  .object({
    jobId: z.string().uuid('Invalid job ID.'),
    status: z
      .enum([
        'submitted',
        'under_review',
        'interviewing',
        'accepted',
        'rejected',
        'withdrawn',
        'all',
      ])
      .optional()
      .default('all'),
    isShortlisted: z.boolean().optional(),
    pipelineTab: PipelineTabEnum.optional().default('all'),
    page: z.number().int().min(1).optional().default(1),
    limit: z.number().int().min(1).max(50).optional().default(20),
  })
  .strict();

export const WithdrawProposalParamsSchema = z
  .object({
    proposalId: z.string().uuid('Invalid proposal ID.'),
  })
  .strict();

export const ShortlistFreelancerParamsSchema = z
  .object({
    proposalId: z.string().uuid('Invalid proposal ID.'),
    isShortlisted: z.boolean(),
  })
  .strict();

export const UpdateProposalStageParamsSchema = z
  .object({
    proposalId: z.string().uuid('Invalid proposal ID.'),
    targetStage: ProposalStageTargetEnum,
  })
  .strict();

export const RejectProposalParamsSchema = z
  .object({
    proposalId: z.string().uuid('Invalid proposal ID.'),
    reason: z.string().trim().max(1000).optional(),
  })
  .strict();

export const SaveProposalNotesParamsSchema = z
  .object({
    proposalId: z.string().uuid('Invalid proposal ID.'),
    notes: z.string().trim().max(5000),
  })
  .strict();

export type SubmitProposalParams = z.infer<typeof SubmitProposalParamsSchema>;
export type ListProposalsParams = z.infer<typeof ListProposalsParamsSchema>;
export type GetJobApplicantsParams = z.infer<typeof GetJobApplicantsParamsSchema>;

export interface ManagedProposal {
  id: string;
  jobId: string;
  jobTitle?: string;
  jobStatus?: string;
  freelancerId: string;
  freelancer?: PublicProfileSummary | null;
  bidAmount: number;
  rateType: 'fixed' | 'hourly';
  deliveryDays: number | null;
  coverLetter: string;
  status: 'submitted' | 'under_review' | 'interviewing' | 'accepted' | 'rejected' | 'withdrawn';
  isShortlisted: boolean;
  shortlistedAt: string | null;
  declinedReason: string | null;
  clientNotes?: string | null;
  contractId: string | null;
  contractStatus: string | null;
  createdAt: string;
  updatedAt: string;
}

interface RawProposalRow {
  id: string;
  job_id: string;
  freelancer_id: string;
  bid_amount: number | string;
  rate_type: 'fixed' | 'hourly';
  delivery_days: number | null;
  cover_letter: string;
  status: ManagedProposal['status'];
  is_shortlisted?: boolean | null;
  shortlisted_at?: string | null;
  declined_reason?: string | null;
  client_notes?: string | null;
  created_at: string;
  updated_at: string;
}

interface RawJobSummary {
  id: string;
  title: string;
  status: string;
  client_id: string;
  company_id: string | null;
}

interface RawContractSummary {
  id: string;
  proposal_id: string;
  status: string;
}

const VALID_CLIENT_STAGE_TRANSITIONS: Record<string, Set<string>> = {
  submitted: new Set(['under_review', 'interviewing']),
  under_review: new Set(['interviewing']),
};

async function isClientManagerForJob(
  supabase: SupabaseClient,
  userId: string,
  job: Pick<RawJobSummary, 'client_id' | 'company_id'>
): Promise<boolean> {
  if (job.client_id === userId) {
    return true;
  }
  if (!job.company_id) {
    return false;
  }
  const { data: member } = await supabase
    .from('company_members')
    .select('role')
    .eq('company_id', job.company_id)
    .eq('user_id', userId)
    .maybeSingle();

  return Boolean(member && HIRING_COMPANY_ROLES.has(String(member.role)));
}

function mapProposalRow(
  row: RawProposalRow,
  opts: {
    job?: RawJobSummary;
    freelancer?: PublicProfileSummary | null;
    contract?: RawContractSummary;
    includeClientNotes: boolean;
  }
): ManagedProposal {
  const mapped: ManagedProposal = {
    id: row.id,
    jobId: row.job_id,
    jobTitle: opts.job?.title,
    jobStatus: opts.job?.status,
    freelancerId: row.freelancer_id,
    freelancer: opts.freelancer ?? null,
    bidAmount: Number(row.bid_amount),
    rateType: row.rate_type,
    deliveryDays:
      row.delivery_days !== null && row.delivery_days !== undefined
        ? Number(row.delivery_days)
        : null,
    coverLetter: row.cover_letter,
    status: row.status,
    isShortlisted: Boolean(row.is_shortlisted),
    shortlistedAt: row.shortlisted_at ?? null,
    declinedReason: row.declined_reason ?? null,
    contractId: opts.contract?.id ?? null,
    contractStatus: opts.contract?.status ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };

  if (opts.includeClientNotes) {
    mapped.clientNotes = row.client_notes ?? null;
  }

  return mapped;
}

async function hydrateProposals(
  supabase: SupabaseClient,
  rows: RawProposalRow[],
  options: {
    jobMap?: Map<string, RawJobSummary>;
    includeClientNotesForJob?: (jobId: string) => boolean;
  } = {}
): Promise<ManagedProposal[]> {
  if (rows.length === 0) return [];

  const jobMap = options.jobMap ?? new Map<string, RawJobSummary>();
  const missingJobIds = Array.from(
    new Set(rows.map((r) => r.job_id).filter((id) => !jobMap.has(id)))
  );

  if (missingJobIds.length > 0) {
    const { data: jobs } = await supabase
      .from('jobs')
      .select('id, title, status, client_id, company_id')
      .in('id', missingJobIds);

    for (const j of (jobs || []) as RawJobSummary[]) {
      jobMap.set(j.id, j);
    }
  }

  const freelancerIds = rows.map((r) => r.freelancer_id);
  const proposalIds = rows.map((r) => r.id);

  const [publicProfiles, contractsRes] = await Promise.all([
    getPublicProfilesMap(supabase, freelancerIds),
    supabase
      .from('contracts')
      .select('id, proposal_id, status')
      .in('proposal_id', proposalIds),
  ]);

  const contractMap = new Map<string, RawContractSummary>();
  for (const c of (contractsRes.data || []) as RawContractSummary[]) {
    if (c.proposal_id) {
      contractMap.set(c.proposal_id, c);
    }
  }

  return rows.map((row) =>
    mapProposalRow(row, {
      job: jobMap.get(row.job_id),
      freelancer: publicProfiles.get(row.freelancer_id) ?? null,
      contract: contractMap.get(row.id),
      includeClientNotes: options.includeClientNotesForJob
        ? options.includeClientNotesForJob(row.job_id)
        : false,
    })
  );
}

/**
 * Submit a proposal for a published job using the user-scoped Supabase client (RLS enforced).
 */
export async function submitProposalWithClient(
  supabase: SupabaseClient,
  userId: string,
  input: SubmitProposalParams
): Promise<{
  success: boolean;
  proposal?: ManagedProposal;
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return { success: false, error: 'Authentication required.', code: 'UNAUTHENTICATED' };
  }

  const parsed = SubmitProposalParamsSchema.safeParse(input);
  if (!parsed.success) {
    return {
      success: false,
      error: parsed.error.issues.map((i) => i.message).join(' '),
      code: 'VALIDATION_ERROR',
    };
  }

  const data = parsed.data;

  const { data: job, error: jobError } = await supabase
    .from('jobs')
    .select('id, title, status, client_id, company_id')
    .eq('id', data.jobId)
    .maybeSingle();

  if (jobError) {
    return { success: false, error: jobError.message, code: 'DATABASE_ERROR' };
  }
  if (!job) {
    return { success: false, error: 'The requested job was not found.', code: 'NOT_FOUND' };
  }

  const typedJob = job as RawJobSummary;

  if (typedJob.status !== 'published') {
    return {
      success: false,
      error: `Cannot submit proposal: job is currently "${typedJob.status}". Proposals are only allowed on published jobs.`,
      code: 'JOB_NOT_PUBLISHED',
    };
  }

  if (await isClientManagerForJob(supabase, userId, typedJob)) {
    return {
      success: false,
      error: 'You cannot submit a proposal to your own job or a job managed by your company.',
      code: 'SELF_APPLICATION_FORBIDDEN',
    };
  }

  const { data: profile } = await supabase
    .from('profiles')
    .select('can_work, is_suspended')
    .eq('id', userId)
    .maybeSingle();

  if (profile?.is_suspended) {
    return {
      success: false,
      error: 'Your account is suspended and cannot submit proposals.',
      code: 'ACCOUNT_SUSPENDED',
    };
  }
  if (profile && profile.can_work === false) {
    return {
      success: false,
      error: 'Freelancer work mode must be enabled on your profile to submit proposals.',
      code: 'FREELANCER_MODE_REQUIRED',
    };
  }

  const { data: existingContract } = await supabase
    .from('contracts')
    .select('id, status')
    .eq('job_id', data.jobId)
    .eq('freelancer_id', userId)
    .in('status', ['active', 'pending_offer', 'paused'])
    .maybeSingle();

  if (existingContract) {
    return {
      success: false,
      error: `You already have a contract (${existingContract.status}) on this job.`,
      code: 'CONTRACT_EXISTS',
    };
  }

  const { data: existingProposal } = await supabase
    .from('proposals')
    .select('id, status')
    .eq('job_id', data.jobId)
    .eq('freelancer_id', userId)
    .not('status', 'in', '("withdrawn","rejected")')
    .maybeSingle();

  if (existingProposal) {
    return {
      success: false,
      error: `You already have an active proposal (${existingProposal.status}) for this job.`,
      code: 'DUPLICATE_PROPOSAL',
    };
  }

  const { data: inserted, error: insertError } = await supabase
    .from('proposals')
    .insert({
      job_id: data.jobId,
      freelancer_id: userId,
      bid_amount: data.bidAmount,
      rate_type: data.rateType,
      delivery_days: data.deliveryDays ?? null,
      cover_letter: data.coverLetter,
      status: 'submitted',
    })
    .select('*')
    .single();

  if (insertError) {
    if (insertError.code === '23505') {
      return {
        success: false,
        error: 'You already have an active proposal submitted for this job.',
        code: 'DUPLICATE_PROPOSAL',
      };
    }
    return {
      success: false,
      error: insertError.message,
      code: insertError.code === '42501' ? 'FORBIDDEN' : 'DATABASE_ERROR',
    };
  }

  const jobMap = new Map<string, RawJobSummary>([[typedJob.id, typedJob]]);
  const [proposal] = await hydrateProposals(supabase, [inserted as RawProposalRow], {
    jobMap,
    includeClientNotesForJob: () => false,
  });

  return { success: true, proposal };
}

/**
 * List proposals for the authenticated user (either as freelancer or as client manager),
 * strictly via the user-scoped Supabase client.
 */
export async function listProposalsWithClient(
  supabase: SupabaseClient,
  userId: string,
  params: Partial<ListProposalsParams> = {}
): Promise<{
  success: boolean;
  proposals: ManagedProposal[];
  total: number;
  page: number;
  limit: number;
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return {
      success: false,
      proposals: [],
      total: 0,
      page: 1,
      limit: 20,
      error: 'Authentication required.',
      code: 'UNAUTHENTICATED',
    };
  }

  const parsed = ListProposalsParamsSchema.safeParse(params);
  if (!parsed.success) {
    return {
      success: false,
      proposals: [],
      total: 0,
      page: 1,
      limit: 20,
      error: parsed.error.issues.map((i) => i.message).join(' '),
      code: 'VALIDATION_ERROR',
    };
  }

  const filters = parsed.data;
  const page = filters.page;
  const limit = filters.limit;
  const from = (page - 1) * limit;
  const to = from + limit - 1;

  const jobMap = new Map<string, RawJobSummary>();
  const clientManagedJobIds = new Set<string>();
  let targetJobIds: string[] = [];
  let freelancerFilterId: string | null = null;

  if (filters.jobId) {
    const { data: job, error: jobErr } = await supabase
      .from('jobs')
      .select('id, title, status, client_id, company_id')
      .eq('id', filters.jobId)
      .maybeSingle();

    if (jobErr) {
      return {
        success: false,
        proposals: [],
        total: 0,
        page,
        limit,
        error: jobErr.message,
        code: 'DATABASE_ERROR',
      };
    }
    if (!job) {
      return {
        success: false,
        proposals: [],
        total: 0,
        page,
        limit,
        error: 'Job not found.',
        code: 'NOT_FOUND',
      };
    }

    const typedJob = job as RawJobSummary;
    jobMap.set(typedJob.id, typedJob);
    const isManager = await isClientManagerForJob(supabase, userId, typedJob);
    if (isManager) {
      clientManagedJobIds.add(typedJob.id);
    }

    if (filters.as === 'client') {
      if (!isManager) {
        return {
          success: false,
          proposals: [],
          total: 0,
          page,
          limit,
          error: 'Unauthorized: you do not have permission to view proposals for this job.',
          code: 'FORBIDDEN',
        };
      }
      targetJobIds = [typedJob.id];
    } else if (filters.as === 'freelancer') {
      targetJobIds = [typedJob.id];
      freelancerFilterId = userId;
    } else {
      targetJobIds = [typedJob.id];
      if (!isManager) {
        freelancerFilterId = userId;
      }
    }
  } else if (filters.as === 'client') {
    const { data: memberships } = await supabase
      .from('company_members')
      .select('company_id, role')
      .eq('user_id', userId);

    const hiringCompanyIds = (memberships || [])
      .filter((m) => HIRING_COMPANY_ROLES.has(String(m.role)))
      .map((m) => m.company_id as string);

    let jobsQuery = supabase.from('jobs').select('id, title, status, client_id, company_id');
    if (hiringCompanyIds.length > 0) {
      jobsQuery = jobsQuery.or(
        `client_id.eq.${userId},company_id.in.(${hiringCompanyIds.join(',')})`
      );
    } else {
      jobsQuery = jobsQuery.eq('client_id', userId);
    }

    const { data: clientJobs, error: jobsErr } = await jobsQuery;
    if (jobsErr) {
      return {
        success: false,
        proposals: [],
        total: 0,
        page,
        limit,
        error: jobsErr.message,
        code: 'DATABASE_ERROR',
      };
    }

    for (const j of (clientJobs || []) as RawJobSummary[]) {
      jobMap.set(j.id, j);
      clientManagedJobIds.add(j.id);
      targetJobIds.push(j.id);
    }

    if (targetJobIds.length === 0) {
      return { success: true, proposals: [], total: 0, page, limit };
    }
  } else {
    freelancerFilterId = userId;
  }

  let query = supabase.from('proposals').select('*', { count: 'exact' });

  if (targetJobIds.length === 1) {
    query = query.eq('job_id', targetJobIds[0]);
  } else if (targetJobIds.length > 1) {
    query = query.in('job_id', targetJobIds);
  }

  if (freelancerFilterId) {
    query = query.eq('freelancer_id', freelancerFilterId);
  }

  if (filters.status && filters.status !== 'all') {
    query = query.eq('status', filters.status);
  }

  if (filters.isShortlisted !== undefined) {
    query = query.eq('is_shortlisted', filters.isShortlisted);
  }

  if (filters.pipelineTab === 'shortlisted') {
    query = query.eq('is_shortlisted', true).neq('status', 'withdrawn');
  } else if (filters.pipelineTab === 'interviewing') {
    query = query.eq('status', 'interviewing');
  } else if (filters.pipelineTab === 'archived') {
    query = query.in('status', ['rejected', 'withdrawn']);
  }

  query = query.order('created_at', { ascending: false }).range(from, to);

  const { data: rows, error: propError, count } = await query;
  if (propError) {
    return {
      success: false,
      proposals: [],
      total: 0,
      page,
      limit,
      error: propError.message,
      code: 'DATABASE_ERROR',
    };
  }

  const proposals = await hydrateProposals(supabase, (rows || []) as RawProposalRow[], {
    jobMap,
    includeClientNotesForJob: (jobId) => clientManagedJobIds.has(jobId),
  });

  return {
    success: true,
    proposals,
    total: count ?? proposals.length,
    page,
    limit,
  };
}

/**
 * Fetch a single proposal by ID with role-appropriate visibility.
 */
export async function getProposalByIdWithClient(
  supabase: SupabaseClient,
  userId: string,
  proposalId: string
): Promise<{
  success: boolean;
  proposal?: ManagedProposal;
  viewerRole?: 'freelancer' | 'client';
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return { success: false, error: 'Authentication required.', code: 'UNAUTHENTICATED' };
  }
  if (!proposalId || !UUID_REGEX.test(proposalId.trim())) {
    return { success: false, error: 'Invalid proposal ID.', code: 'VALIDATION_ERROR' };
  }

  const { data: row, error } = await supabase
    .from('proposals')
    .select('*')
    .eq('id', proposalId.trim())
    .maybeSingle();

  if (error) {
    return { success: false, error: error.message, code: 'DATABASE_ERROR' };
  }
  if (!row) {
    return {
      success: false,
      error: 'Proposal not found or not accessible.',
      code: 'NOT_FOUND',
    };
  }

  const typedRow = row as RawProposalRow;
  const { data: job } = await supabase
    .from('jobs')
    .select('id, title, status, client_id, company_id')
    .eq('id', typedRow.job_id)
    .maybeSingle();

  const typedJob = job as RawJobSummary | null;
  const isManager = typedJob ? await isClientManagerForJob(supabase, userId, typedJob) : false;
  const isFreelancer = typedRow.freelancer_id === userId;

  if (!isManager && !isFreelancer) {
    return {
      success: false,
      error: 'You do not have permission to view this proposal.',
      code: 'FORBIDDEN',
    };
  }

  const jobMap = new Map<string, RawJobSummary>();
  if (typedJob) jobMap.set(typedJob.id, typedJob);

  const [proposal] = await hydrateProposals(supabase, [typedRow], {
    jobMap,
    includeClientNotesForJob: () => isManager,
  });

  return {
    success: true,
    proposal,
    viewerRole: isManager ? 'client' : 'freelancer',
  };
}

/**
 * Client-only: list applicants and proposals for a specific job.
 */
export async function getJobApplicantsWithClient(
  supabase: SupabaseClient,
  userId: string,
  params: GetJobApplicantsParams
) {
  const parsed = GetJobApplicantsParamsSchema.safeParse(params);
  if (!parsed.success) {
    return {
      success: false,
      proposals: [] as ManagedProposal[],
      total: 0,
      page: 1,
      limit: 20,
      error: parsed.error.issues.map((i) => i.message).join(' '),
      code: 'VALIDATION_ERROR',
    };
  }

  return listProposalsWithClient(supabase, userId, {
    ...parsed.data,
    as: 'client',
  });
}

/**
 * Freelancer-only: withdraw an active proposal.
 */
export async function withdrawProposalWithClient(
  supabase: SupabaseClient,
  userId: string,
  proposalId: string
): Promise<{
  success: boolean;
  proposal?: ManagedProposal;
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return { success: false, error: 'Authentication required.', code: 'UNAUTHENTICATED' };
  }
  if (!proposalId || !UUID_REGEX.test(proposalId.trim())) {
    return { success: false, error: 'Invalid proposal ID.', code: 'VALIDATION_ERROR' };
  }

  const { data: existing, error: fetchErr } = await supabase
    .from('proposals')
    .select('*')
    .eq('id', proposalId.trim())
    .maybeSingle();

  if (fetchErr) {
    return { success: false, error: fetchErr.message, code: 'DATABASE_ERROR' };
  }
  if (!existing) {
    return { success: false, error: 'Proposal not found or not accessible.', code: 'NOT_FOUND' };
  }

  const typed = existing as RawProposalRow;
  if (typed.freelancer_id !== userId) {
    return {
      success: false,
      error: 'Only the freelancer who submitted this proposal can withdraw it.',
      code: 'FORBIDDEN',
    };
  }

  if (['accepted', 'rejected', 'withdrawn'].includes(typed.status)) {
    return {
      success: false,
      error: `Proposal is already in terminal state "${typed.status}" and cannot be withdrawn.`,
      code: 'INVALID_STATE_TRANSITION',
    };
  }

  const { data: updated, error: updateErr } = await supabase
    .from('proposals')
    .update({ status: 'withdrawn' })
    .eq('id', typed.id)
    .select('*')
    .single();

  if (updateErr) {
    return { success: false, error: updateErr.message, code: 'DATABASE_ERROR' };
  }

  const [proposal] = await hydrateProposals(supabase, [updated as RawProposalRow], {
    includeClientNotesForJob: () => false,
  });

  return { success: true, proposal };
}

/**
 * Client-only: toggle shortlist status via atomic PostgreSQL RPC `toggle_proposal_shortlist`.
 */
export async function shortlistProposalWithClient(
  supabase: SupabaseClient,
  userId: string,
  proposalId: string,
  isShortlisted: boolean
): Promise<{
  success: boolean;
  proposalId?: string;
  isShortlisted?: boolean;
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return { success: false, error: 'Authentication required.', code: 'UNAUTHENTICATED' };
  }
  if (!proposalId || !UUID_REGEX.test(proposalId.trim())) {
    return { success: false, error: 'Invalid proposal ID.', code: 'VALIDATION_ERROR' };
  }

  const lookup = await getProposalByIdWithClient(supabase, userId, proposalId.trim());
  if (!lookup.success || !lookup.proposal) {
    return {
      success: false,
      error: lookup.error || 'Proposal not found.',
      code: lookup.code || 'NOT_FOUND',
    };
  }
  if (lookup.viewerRole !== 'client') {
    return {
      success: false,
      error: 'Only client managers can shortlist proposals.',
      code: 'FORBIDDEN',
    };
  }
  if (lookup.proposal.status === 'withdrawn') {
    return {
      success: false,
      error: 'Cannot shortlist a withdrawn proposal.',
      code: 'INVALID_STATE_TRANSITION',
    };
  }

  const { error: rpcErr } = await supabase.rpc('toggle_proposal_shortlist', {
    p_proposal_id: proposalId.trim(),
    p_shortlist: isShortlisted,
  });

  if (rpcErr) {
    return {
      success: false,
      error: rpcErr.message,
      code: rpcErr.code === '42501' ? 'FORBIDDEN' : 'DATABASE_ERROR',
    };
  }

  return {
    success: true,
    proposalId: proposalId.trim(),
    isShortlisted,
  };
}

/**
 * Client-only: advance a proposal stage (`under_review` or `interviewing`).
 */
export async function updateProposalStageWithClient(
  supabase: SupabaseClient,
  userId: string,
  proposalId: string,
  targetStage: 'under_review' | 'interviewing'
): Promise<{
  success: boolean;
  proposal?: ManagedProposal;
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return { success: false, error: 'Authentication required.', code: 'UNAUTHENTICATED' };
  }
  if (!proposalId || !UUID_REGEX.test(proposalId.trim())) {
    return { success: false, error: 'Invalid proposal ID.', code: 'VALIDATION_ERROR' };
  }

  const lookup = await getProposalByIdWithClient(supabase, userId, proposalId.trim());
  if (!lookup.success || !lookup.proposal) {
    return {
      success: false,
      error: lookup.error || 'Proposal not found.',
      code: lookup.code || 'NOT_FOUND',
    };
  }
  if (lookup.viewerRole !== 'client') {
    return {
      success: false,
      error: 'Only client managers can update proposal review stages.',
      code: 'FORBIDDEN',
    };
  }

  const currentStatus = lookup.proposal.status;
  if (currentStatus === targetStage) {
    return { success: true, proposal: lookup.proposal };
  }

  const allowed = VALID_CLIENT_STAGE_TRANSITIONS[currentStatus];
  if (!allowed || !allowed.has(targetStage)) {
    return {
      success: false,
      error: `Cannot transition proposal from "${currentStatus}" to "${targetStage}".`,
      code: 'INVALID_STATE_TRANSITION',
    };
  }

  const { data: updated, error: updateErr } = await supabase
    .from('proposals')
    .update({ status: targetStage })
    .eq('id', proposalId.trim())
    .select('*')
    .single();

  if (updateErr) {
    return { success: false, error: updateErr.message, code: 'DATABASE_ERROR' };
  }

  const [proposal] = await hydrateProposals(supabase, [updated as RawProposalRow], {
    includeClientNotesForJob: () => true,
  });

  return { success: true, proposal };
}

/**
 * Client-only: reject/decline a proposal via atomic PostgreSQL RPC `decline_proposal`.
 */
export async function declineProposalWithClient(
  supabase: SupabaseClient,
  userId: string,
  proposalId: string,
  reason?: string
): Promise<{
  success: boolean;
  proposalId?: string;
  status?: 'rejected';
  declinedReason?: string | null;
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return { success: false, error: 'Authentication required.', code: 'UNAUTHENTICATED' };
  }
  if (!proposalId || !UUID_REGEX.test(proposalId.trim())) {
    return { success: false, error: 'Invalid proposal ID.', code: 'VALIDATION_ERROR' };
  }

  const lookup = await getProposalByIdWithClient(supabase, userId, proposalId.trim());
  if (!lookup.success || !lookup.proposal) {
    return {
      success: false,
      error: lookup.error || 'Proposal not found.',
      code: lookup.code || 'NOT_FOUND',
    };
  }
  if (lookup.viewerRole !== 'client') {
    return {
      success: false,
      error: 'Only client managers can reject proposals.',
      code: 'FORBIDDEN',
    };
  }

  if (['accepted', 'rejected', 'withdrawn'].includes(lookup.proposal.status)) {
    return {
      success: false,
      error: `Proposal is already in terminal state "${lookup.proposal.status}".`,
      code: 'INVALID_STATE_TRANSITION',
    };
  }

  const trimmedReason = reason?.trim() || null;
  const { error: rpcErr } = await supabase.rpc('decline_proposal', {
    p_proposal_id: proposalId.trim(),
    p_reason: trimmedReason,
  });

  if (rpcErr) {
    return {
      success: false,
      error: rpcErr.message,
      code: rpcErr.code === '42501' ? 'FORBIDDEN' : 'DATABASE_ERROR',
    };
  }

  return {
    success: true,
    proposalId: proposalId.trim(),
    status: 'rejected',
    declinedReason: trimmedReason,
  };
}

/**
 * Client-only: save private internal evaluation notes via atomic PostgreSQL RPC `set_proposal_notes`.
 */
export async function saveProposalNotesWithClient(
  supabase: SupabaseClient,
  userId: string,
  proposalId: string,
  notes: string
): Promise<{
  success: boolean;
  proposalId?: string;
  clientNotes?: string;
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return { success: false, error: 'Authentication required.', code: 'UNAUTHENTICATED' };
  }
  if (!proposalId || !UUID_REGEX.test(proposalId.trim())) {
    return { success: false, error: 'Invalid proposal ID.', code: 'VALIDATION_ERROR' };
  }

  const parsed = SaveProposalNotesParamsSchema.safeParse({ proposalId, notes });
  if (!parsed.success) {
    return {
      success: false,
      error: parsed.error.issues.map((i) => i.message).join(' '),
      code: 'VALIDATION_ERROR',
    };
  }

  const lookup = await getProposalByIdWithClient(supabase, userId, parsed.data.proposalId);
  if (!lookup.success || !lookup.proposal) {
    return {
      success: false,
      error: lookup.error || 'Proposal not found.',
      code: lookup.code || 'NOT_FOUND',
    };
  }
  if (lookup.viewerRole !== 'client') {
    return {
      success: false,
      error: 'Only client managers can save candidate notes.',
      code: 'FORBIDDEN',
    };
  }

  const { error: rpcErr } = await supabase.rpc('set_proposal_notes', {
    p_proposal_id: parsed.data.proposalId,
    p_notes: parsed.data.notes,
  });

  if (rpcErr) {
    return {
      success: false,
      error: rpcErr.message,
      code: rpcErr.code === '42501' ? 'FORBIDDEN' : 'DATABASE_ERROR',
    };
  }

  return {
    success: true,
    proposalId: parsed.data.proposalId,
    clientNotes: parsed.data.notes,
  };
}
