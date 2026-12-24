import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { Job } from '../types';
import { getMyAccountWithClient } from './account';
import {
  getJobByIdWithClient,
  mapSupabaseJobToFrontend,
  type SupabaseJobRow,
} from './jobs';
import { getPublicProfilesMap } from './public-profiles';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ProjectTypeEnum = z.enum(['fixed', 'hourly']);
export const ExperienceLevelEnum = z.enum(['entry', 'intermediate', 'expert']);
export const ProjectDurationEnum = z.enum([
  'less_than_1_month',
  '1_to_3_months',
  '3_to_6_months',
  'more_than_6_months',
]);
export const CreateJobStatusEnum = z.enum(['draft', 'published']);
export const ListMyJobsStatusEnum = z.enum([
  'draft',
  'published',
  'in_progress',
  'completed',
  'cancelled',
  'all',
]);
export const CloseJobTargetStatusEnum = z.enum(['cancelled', 'completed']);

export const CreateJobParamsSchema = z
  .object({
    title: z.string().trim().min(5, 'Title must be at least 5 characters.').max(200),
    description: z
      .string()
      .trim()
      .min(20, 'Description must be at least 20 characters.')
      .max(10000),
    category: z.string().trim().min(1).max(100).optional(),
    skills: z
      .array(z.string().trim().min(1).max(60))
      .min(1, 'At least one skill is required.')
      .max(20),
    experienceLevel: ExperienceLevelEnum,
    projectType: ProjectTypeEnum,
    fixedAmount: z.number().positive().max(10_000_000).optional(),
    budgetMin: z.number().min(0).max(10_000_000).optional(),
    budgetMax: z.number().min(0).max(10_000_000).optional(),
    duration: ProjectDurationEnum,
    companyId: z.string().uuid().optional(),
    status: CreateJobStatusEnum.default('published'),
  })
  .strict();

export const UpdateJobParamsSchema = z
  .object({
    jobId: z.string().uuid('Invalid job ID.'),
    title: z.string().trim().min(5).max(200).optional(),
    description: z.string().trim().min(20).max(10000).optional(),
    category: z.string().trim().min(1).max(100).optional(),
    skills: z.array(z.string().trim().min(1).max(60)).min(1).max(20).optional(),
    experienceLevel: ExperienceLevelEnum.optional(),
    projectType: ProjectTypeEnum.optional(),
    fixedAmount: z.number().positive().max(10_000_000).optional(),
    budgetMin: z.number().min(0).max(10_000_000).optional(),
    budgetMax: z.number().min(0).max(10_000_000).optional(),
    duration: ProjectDurationEnum.optional(),
    status: CreateJobStatusEnum.optional(),
  })
  .strict();

export const ListMyJobsParamsSchema = z
  .object({
    status: ListMyJobsStatusEnum.optional().default('all'),
    sortBy: z
      .enum(['newest', 'updated', 'budget_high', 'proposals_high'])
      .optional()
      .default('newest'),
    page: z.number().int().min(1).optional().default(1),
    limit: z.number().int().min(1).max(50).optional().default(20),
  })
  .strict();

export const CloseJobParamsSchema = z
  .object({
    jobId: z.string().uuid('Invalid job ID.'),
    targetStatus: CloseJobTargetStatusEnum.optional().default('cancelled'),
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

export type CreateJobParams = z.infer<typeof CreateJobParamsSchema>;
export type UpdateJobParams = z.infer<typeof UpdateJobParamsSchema>;
export type ListMyJobsParams = z.infer<typeof ListMyJobsParamsSchema>;
export type CloseJobParams = z.infer<typeof CloseJobParamsSchema>;

export interface JobPermissionCheck {
  allowed: boolean;
  error?: string;
  code?: 'UNAUTHENTICATED' | 'FORBIDDEN' | 'SUSPENDED' | 'DATABASE_ERROR';
  hiringCompanyIds?: string[];
}

const HIRING_COMPANY_ROLES = new Set(['owner', 'admin', 'hiring_manager']);

/**
 * Verifies the authenticated user is not suspended and has client/recruiter
 * permission to post or manage jobs (either `canHire` or a hiring role in a company).
 */
export async function verifyClientHiringPermission(
  supabase: SupabaseClient,
  userId: string,
  companyId?: string
): Promise<JobPermissionCheck> {
  if (!userId) {
    return {
      allowed: false,
      error: 'Authentication required.',
      code: 'UNAUTHENTICATED',
    };
  }

  const accountRes = await getMyAccountWithClient(supabase, { id: userId });
  if (!accountRes.success || !accountRes.account) {
    return {
      allowed: false,
      error: accountRes.error || 'Unable to verify account permissions.',
      code:
        accountRes.code === 'UNAUTHENTICATED'
          ? 'UNAUTHENTICATED'
          : 'DATABASE_ERROR',
    };
  }

  const account = accountRes.account;
  if (account.isSuspended) {
    return {
      allowed: false,
      error: 'Account is suspended and cannot manage jobs.',
      code: 'SUSPENDED',
    };
  }

  const hiringCompanyIds = account.companies
    .filter((c) => HIRING_COMPANY_ROLES.has(c.role))
    .map((c) => c.id);

  if (companyId) {
    if (!hiringCompanyIds.includes(companyId)) {
      return {
        allowed: false,
        error: 'You do not have hiring authority for the specified company.',
        code: 'FORBIDDEN',
      };
    }
    return { allowed: true, hiringCompanyIds };
  }

  if (!account.canHire && hiringCompanyIds.length === 0) {
    return {
      allowed: false,
      error:
        'Client or recruiter permissions are required to post or manage jobs.',
      code: 'FORBIDDEN',
    };
  }

  return { allowed: true, hiringCompanyIds };
}

export function validateJobBudgetAndStatus(input: {
  title: string;
  description: string;
  projectType: 'fixed' | 'hourly';
  fixedAmount?: number;
  budgetMin?: number;
  budgetMax?: number;
  status: 'draft' | 'published';
}):
  | { ok: true; budgetMin: number; budgetMax: number | null }
  | { ok: false; error: string } {
  if (input.status === 'published') {
    if (input.title.trim().length < 10) {
      return {
        ok: false,
        error: 'Published jobs require a title of at least 10 characters.',
      };
    }
    if (input.description.trim().length < 50) {
      return {
        ok: false,
        error:
          'Published jobs require a description of at least 50 characters.',
      };
    }
  }

  if (input.projectType === 'fixed') {
    const fixed = Number(input.fixedAmount ?? input.budgetMin ?? 0);
    if (!Number.isFinite(fixed) || fixed <= 0) {
      return {
        ok: false,
        error: 'Fixed-price jobs require a positive budget amount.',
      };
    }
    return { ok: true, budgetMin: fixed, budgetMax: null };
  }

  const min = Number(input.budgetMin ?? 0);
  const max = Number(input.budgetMax ?? 0);
  if (!Number.isFinite(min) || !Number.isFinite(max) || min <= 0 || max < min) {
    return {
      ok: false,
      error:
        'Hourly jobs require valid positive rates with budgetMax >= budgetMin > 0.',
    };
  }

  return { ok: true, budgetMin: min, budgetMax: max };
}

async function resolveCategoryId(
  supabase: SupabaseClient,
  categoryName?: string
): Promise<string | null> {
  if (categoryName?.trim()) {
    const clean = categoryName.trim();
    const { data: byName } = await supabase
      .from('categories')
      .select('id')
      .ilike('name', clean)
      .limit(1)
      .maybeSingle();
    if (byName?.id) return byName.id;

    const { data: bySlug } = await supabase
      .from('categories')
      .select('id')
      .eq('slug', clean.toLowerCase())
      .limit(1)
      .maybeSingle();
    if (bySlug?.id) return bySlug.id;
  }

  const { data: fallback } = await supabase
    .from('categories')
    .select('id')
    .limit(1)
    .maybeSingle();
  return fallback?.id ?? null;
}

async function syncJobSkills(
  supabase: SupabaseClient,
  jobId: string,
  skills: string[],
  replaceExisting = false
): Promise<void> {
  if (replaceExisting) {
    await supabase.from('job_skills').delete().eq('job_id', jobId);
  }

  const seenSlugs = new Set<string>();
  for (const rawSkill of skills) {
    const name = rawSkill.trim();
    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');
    if (!slug || seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);

    let skillId: string | null = null;
    const { data: existingSkill } = await supabase
      .from('skills')
      .select('id')
      .eq('slug', slug)
      .maybeSingle();

    if (existingSkill?.id) {
      skillId = existingSkill.id;
    } else {
      const { data: newSkill } = await supabase
        .from('skills')
        .insert({ name, slug })
        .select('id')
        .maybeSingle();
      if (newSkill?.id) skillId = newSkill.id;
    }

    if (skillId) {
      await supabase.from('job_skills').insert({
        job_id: jobId,
        skill_id: skillId,
      });
    }
  }
}

async function verifyJobOwnership(
  supabase: SupabaseClient,
  userId: string,
  job: { client_id: string; company_id?: string | null }
): Promise<boolean> {
  if (job.client_id === userId) return true;
  if (!job.company_id) return false;

  const { data: member } = await supabase
    .from('company_members')
    .select('role')
    .eq('company_id', job.company_id)
    .eq('user_id', userId)
    .in('role', ['owner', 'admin', 'hiring_manager'])
    .maybeSingle();

  return Boolean(member);
}

export async function createJobWithClient(
  supabase: SupabaseClient,
  userId: string,
  input: CreateJobParams
): Promise<{
  success: boolean;
  job?: Job;
  status?: string;
  error?: string;
  code?: string;
}> {
  const resolvedStatus = input.status ?? 'published';

  const perm = await verifyClientHiringPermission(
    supabase,
    userId,
    input.companyId
  );
  if (!perm.allowed) {
    return { success: false, error: perm.error, code: perm.code };
  }

  const budgetCheck = validateJobBudgetAndStatus({
    title: input.title,
    description: input.description,
    projectType: input.projectType,
    fixedAmount: input.fixedAmount,
    budgetMin: input.budgetMin,
    budgetMax: input.budgetMax,
    status: resolvedStatus,
  });
  if (!budgetCheck.ok) {
    return {
      success: false,
      error: budgetCheck.error,
      code: 'VALIDATION_ERROR',
    };
  }

  // Duplicate submission protection: reject identical title by same client within 60s
  const cutoffIso = new Date(Date.now() - 60_000).toISOString();
  const { data: recentDuplicate } = await supabase
    .from('jobs')
    .select('id, status')
    .eq('client_id', userId)
    .eq('title', input.title.trim())
    .gte('created_at', cutoffIso)
    .limit(1)
    .maybeSingle();

  if (recentDuplicate?.id) {
    return {
      success: false,
      error: `Duplicate submission prevented: a job with this title was just created (id: ${recentDuplicate.id}).`,
      code: 'DUPLICATE_SUBMISSION',
    };
  }

  const categoryId = await resolveCategoryId(supabase, input.category);
  if (resolvedStatus === 'published' && !categoryId) {
    return {
      success: false,
      error: 'Unable to resolve a valid job category for publication.',
      code: 'VALIDATION_ERROR',
    };
  }

  const { data: insertedJob, error: insertError } = await supabase
    .from('jobs')
    .insert({
      client_id: userId,
      company_id: input.companyId || null,
      category_id: categoryId,
      title: input.title.trim(),
      description: input.description.trim(),
      project_type: input.projectType,
      budget_min: budgetCheck.budgetMin,
      budget_max: budgetCheck.budgetMax,
      experience_level: input.experienceLevel,
      duration: input.duration,
      status: resolvedStatus,
    })
    .select()
    .single();

  if (insertError || !insertedJob) {
    return {
      success: false,
      error: insertError?.message || 'Failed to create job.',
      code: insertError?.code || 'DATABASE_ERROR',
    };
  }

  await syncJobSkills(supabase, insertedJob.id, input.skills, false);

  const fetched = await getJobByIdWithClient(supabase, insertedJob.id, {
    allowFallback: false,
  });

  return {
    success: true,
    status: insertedJob.status,
    job:
      fetched.job ||
      mapSupabaseJobToFrontend(insertedJob as unknown as SupabaseJobRow),
  };
}

export async function updateJobWithClient(
  supabase: SupabaseClient,
  userId: string,
  input: UpdateJobParams
): Promise<{
  success: boolean;
  job?: Job;
  status?: string;
  error?: string;
  code?: string;
}> {
  if (!UUID_REGEX.test(input.jobId)) {
    return { success: false, error: 'Invalid job ID.', code: 'INVALID_ID' };
  }

  const perm = await verifyClientHiringPermission(supabase, userId);
  if (!perm.allowed) {
    return { success: false, error: perm.error, code: perm.code };
  }

  const { data: existing, error: fetchError } = await supabase
    .from('jobs')
    .select(
      'id, client_id, company_id, title, description, project_type, budget_min, budget_max, experience_level, duration, status, category_id'
    )
    .eq('id', input.jobId)
    .maybeSingle();

  if (fetchError || !existing) {
    return { success: false, error: 'Job not found.', code: 'NOT_FOUND' };
  }

  const isOwner = await verifyJobOwnership(supabase, userId, existing);
  if (!isOwner) {
    return {
      success: false,
      error: 'Forbidden: you do not have permission to update this job.',
      code: 'FORBIDDEN',
    };
  }

  if (existing.status === 'cancelled' || existing.status === 'completed') {
    return {
      success: false,
      error: `Cannot update a job with status "${existing.status}".`,
      code: 'INVALID_STATUS',
    };
  }

  const nextStatus = (input.status ?? existing.status) as 'draft' | 'published';
  const nextTitle = input.title?.trim() ?? existing.title;
  const nextDesc = input.description?.trim() ?? existing.description;
  const nextProjectType = (input.projectType ?? existing.project_type) as
    | 'fixed'
    | 'hourly';

  const hasBudgetUpdate =
    input.projectType !== undefined ||
    input.fixedAmount !== undefined ||
    input.budgetMin !== undefined ||
    input.budgetMax !== undefined;

  const budgetCheck = validateJobBudgetAndStatus({
    title: nextTitle,
    description: nextDesc,
    projectType: nextProjectType,
    fixedAmount: hasBudgetUpdate
      ? input.fixedAmount
      : nextProjectType === 'fixed'
      ? Number(existing.budget_min ?? 0)
      : undefined,
    budgetMin: hasBudgetUpdate
      ? input.budgetMin
      : Number(existing.budget_min ?? 0),
    budgetMax: hasBudgetUpdate
      ? input.budgetMax
      : existing.budget_max != null
      ? Number(existing.budget_max)
      : undefined,
    status: nextStatus === 'published' ? 'published' : 'draft',
  });

  if (!budgetCheck.ok) {
    return {
      success: false,
      error: budgetCheck.error,
      code: 'VALIDATION_ERROR',
    };
  }

  const updatePayload: Record<string, string | number | null> = {};
  if (input.title !== undefined) updatePayload.title = nextTitle;
  if (input.description !== undefined) updatePayload.description = nextDesc;
  if (input.experienceLevel !== undefined)
    updatePayload.experience_level = input.experienceLevel;
  if (input.duration !== undefined) updatePayload.duration = input.duration;
  if (input.status !== undefined) updatePayload.status = input.status;
  if (hasBudgetUpdate) {
    updatePayload.project_type = nextProjectType;
    updatePayload.budget_min = budgetCheck.budgetMin;
    updatePayload.budget_max = budgetCheck.budgetMax;
  }
  if (input.category !== undefined) {
    const resolvedCat = await resolveCategoryId(supabase, input.category);
    if (resolvedCat) updatePayload.category_id = resolvedCat;
  }

  if (Object.keys(updatePayload).length === 0 && !input.skills) {
    return {
      success: false,
      error: 'No valid update fields provided.',
      code: 'VALIDATION_ERROR',
    };
  }

  if (Object.keys(updatePayload).length > 0) {
    const { error: updateError } = await supabase
      .from('jobs')
      .update(updatePayload)
      .eq('id', input.jobId);

    if (updateError) {
      return {
        success: false,
        error: updateError.message,
        code: updateError.code || 'DATABASE_ERROR',
      };
    }
  }

  if (input.skills) {
    await syncJobSkills(supabase, input.jobId, input.skills, true);
  }

  const fetched = await getJobByIdWithClient(supabase, input.jobId, {
    allowFallback: false,
  });

  return {
    success: true,
    status: nextStatus,
    job: fetched.job || undefined,
  };
}

export async function listMyJobsWithClient(
  supabase: SupabaseClient,
  userId: string,
  params: ListMyJobsParams
): Promise<{
  success: boolean;
  jobs: Job[];
  total: number;
  page: number;
  limit: number;
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return {
      success: false,
      jobs: [],
      total: 0,
      page: params.page,
      limit: params.limit,
      error: 'Authentication required.',
      code: 'UNAUTHENTICATED',
    };
  }

  let dbQuery = supabase
    .from('jobs')
    .select(
      `
      *,
      companies (id, name, location),
      categories (id, name, slug),
      job_skills (
        skills (id, name, slug)
      )
    `,
      { count: 'exact' }
    )
    .eq('client_id', userId);

  if (params.status && params.status !== 'all') {
    dbQuery = dbQuery.eq('status', params.status);
  }

  switch (params.sortBy) {
    case 'updated':
      dbQuery = dbQuery.order('updated_at', { ascending: false });
      break;
    case 'budget_high':
      dbQuery = dbQuery.order('budget_max', {
        ascending: false,
        nullsFirst: false,
      });
      break;
    case 'proposals_high':
      dbQuery = dbQuery.order('proposals_count', { ascending: false });
      break;
    case 'newest':
    default:
      dbQuery = dbQuery.order('created_at', { ascending: false });
      break;
  }

  const from = (params.page - 1) * params.limit;
  const to = from + params.limit - 1;
  dbQuery = dbQuery.range(from, to);

  const { data, error, count } = await dbQuery;
  if (error) {
    return {
      success: false,
      jobs: [],
      total: 0,
      page: params.page,
      limit: params.limit,
      error: error.message,
      code: 'DATABASE_ERROR',
    };
  }

  const rows = (data || []) as unknown as SupabaseJobRow[];
  const profilesMap = await getPublicProfilesMap(
    supabase,
    rows.map((r) => r.client_id)
  );
  const jobs = rows.map((row) =>
    mapSupabaseJobToFrontend(row, profilesMap.get(row.client_id))
  );

  return {
    success: true,
    jobs,
    total: count ?? jobs.length,
    page: params.page,
    limit: params.limit,
  };
}

export async function closeJobWithClient(
  supabase: SupabaseClient,
  userId: string,
  input: CloseJobParams
): Promise<{
  success: boolean;
  job?: Job;
  status?: string;
  previousStatus?: string;
  error?: string;
  code?: string;
}> {
  if (!UUID_REGEX.test(input.jobId)) {
    return { success: false, error: 'Invalid job ID.', code: 'INVALID_ID' };
  }

  const perm = await verifyClientHiringPermission(supabase, userId);
  if (!perm.allowed) {
    return { success: false, error: perm.error, code: perm.code };
  }

  const { data: existing, error: fetchError } = await supabase
    .from('jobs')
    .select('id, client_id, company_id, status')
    .eq('id', input.jobId)
    .maybeSingle();

  if (fetchError || !existing) {
    return { success: false, error: 'Job not found.', code: 'NOT_FOUND' };
  }

  const isOwner = await verifyJobOwnership(supabase, userId, existing);
  if (!isOwner) {
    return {
      success: false,
      error: 'Forbidden: you do not have permission to close this job.',
      code: 'FORBIDDEN',
    };
  }

  if (existing.status === 'cancelled' || existing.status === 'completed') {
    return {
      success: false,
      error: `Job is already closed with status "${existing.status}".`,
      code: 'ALREADY_CLOSED',
    };
  }

  const allowedFromStatuses = new Set(['draft', 'published', 'in_progress']);
  if (!allowedFromStatuses.has(existing.status)) {
    return {
      success: false,
      error: `Invalid status transition from "${existing.status}" to "${input.targetStatus}".`,
      code: 'INVALID_STATUS_TRANSITION',
    };
  }

  const { error: updateError } = await supabase
    .from('jobs')
    .update({ status: input.targetStatus })
    .eq('id', input.jobId);

  if (updateError) {
    return {
      success: false,
      error: updateError.message,
      code: updateError.code || 'DATABASE_ERROR',
    };
  }

  const fetched = await getJobByIdWithClient(supabase, input.jobId, {
    allowFallback: false,
  });

  return {
    success: true,
    previousStatus: existing.status,
    status: input.targetStatus,
    job: fetched.job || undefined,
  };
}
