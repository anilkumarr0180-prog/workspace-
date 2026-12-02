'use server';

import { createClient } from '../supabase/server';
import { Job, ProjectType, ExperienceLevel, ProjectDuration } from '../types';
import { createNotification } from './notifications';
import { queueAndDispatchEmail } from '../email/queue';
import {
  mapSupabaseJobToFrontend,
  searchJobsWithClient,
  getJobByIdWithClient,
  type GetJobsFilters,
  type GetJobsResult,
  type SupabaseJobRow,
} from '../domain/jobs';

export type { GetJobsFilters, GetJobsResult };

export interface CreateJobInput {
  title: string;
  category: string;
  description: string;
  responsibilities?: string[];
  deliverables?: string[];
  projectType: ProjectType;
  budgetMin?: number;
  budgetMax?: number;
  fixedAmount?: number;
  experienceLevel: ExperienceLevel;
  duration: ProjectDuration;
  skills: string[];
  companyId?: string;
  clientName?: string;
  companyName?: string;
}

/**
 * Server action to format a Supabase job row into the frontend Job interface.
 */
export async function formatJobForFrontend(row: SupabaseJobRow): Promise<Job> {
  return mapSupabaseJobToFrontend(row);
}

/**
 * Fetch jobs with search, filtering, and pagination.
 * Queries Supabase `jobs` table with fallbacks for local/pre-migration states.
 */
export async function getJobs(filters: GetJobsFilters = {}): Promise<GetJobsResult> {
  const supabase = await createClient();
  return searchJobsWithClient(supabase, filters, { allowFallback: true });
}

/**
 * Fetch a single job by its ID.
 */
export async function getJobById(id: string): Promise<{ job: Job | null; source: 'supabase' | 'fallback' }> {
  const supabase = await createClient();
  const result = await getJobByIdWithClient(supabase, id, { allowFallback: true });
  return { job: result.job, source: result.source };
}

/**
 * Create a new job in the database.
 * Strictly verifies authentication on the server and validates all business constraints.
 */
export async function createJob(input: CreateJobInput): Promise<{
  success: boolean;
  job?: Job;
  error?: string;
  fieldErrors?: Record<string, string>;
}> {
  const fieldErrors: Record<string, string> = {};

  // 1. Input Validation
  const trimmedTitle = input.title?.trim() || '';
  if (!trimmedTitle) {
    fieldErrors.title = 'Title is required.';
  } else if (trimmedTitle.length < 10) {
    fieldErrors.title = 'Title must be at least 10 characters.';
  }

  const trimmedDesc = input.description?.trim() || '';
  if (!trimmedDesc) {
    fieldErrors.description = 'Description is required.';
  } else if (trimmedDesc.length < 50) {
    fieldErrors.description = 'Description must be at least 50 characters.';
  }

  if (!input.skills || input.skills.length === 0) {
    fieldErrors.skills = 'At least one skill is required.';
  }

  let budgetMin: number | null = null;
  let budgetMax: number | null = null;

  if (input.projectType === 'fixed') {
    const fixed = Number(input.fixedAmount || input.budgetMin || 0);
    if (fixed <= 0) {
      fieldErrors.budget = 'Fixed budget must be a positive number.';
    } else {
      budgetMin = fixed;
      budgetMax = null;
    }
  } else {
    const min = Number(input.budgetMin || 0);
    const max = Number(input.budgetMax || 0);
    if (min <= 0 || max <= 0 || max < min) {
      fieldErrors.budget = 'Hourly budget requires a valid range (max >= min > 0).';
    } else {
      budgetMin = min;
      budgetMax = max;
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    return { success: false, fieldErrors };
  }

  // 2. Authentication Check
  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return {
      success: false,
      error: 'Authentication required. Please sign in to post a live database job.',
    };
  }

  try {
    // 3. Resolve Category ID safely (with fallback so trigger never rejects null category)
    let categoryId: string | null = null;
    if (input.category) {
      try {
        const { data: catData } = await supabase
          .from('categories')
          .select('id')
          .eq('name', input.category)
          .maybeSingle();

        if (catData) {
          categoryId = catData.id;
        } else {
          const { data: firstCat } = await supabase
            .from('categories')
            .select('id')
            .limit(1)
            .maybeSingle();
          if (firstCat) categoryId = firstCat.id;
        }
      } catch {
        // Non-blocking fallback
      }
    }

    if (!categoryId) {
      try {
        const { data: fallbackCat } = await supabase
          .from('categories')
          .select('id')
          .limit(1)
          .maybeSingle();
        if (fallbackCat) categoryId = fallbackCat.id;
      } catch {
        // Non-blocking
      }
    }

    // 4. Insert Job Record
    const insertPayload: Record<string, string | number | boolean | null> = {
      client_id: user.id,
      title: trimmedTitle,
      description: trimmedDesc,
      project_type: input.projectType,
      budget_min: budgetMin,
      budget_max: budgetMax,
      experience_level: input.experienceLevel,
      duration: input.duration,
      status: 'published',
      category_id: categoryId,
      company_id: input.companyId || null,
    };

    const { data: insertedJob, error: insertError } = await supabase
      .from('jobs')
      .insert(insertPayload)
      .select()
      .single();

    if (insertError) {
      return {
        success: false,
        error: `Database error: ${insertError.message}`,
      };
    }

    // 4b. Ensure user profile can hire and sync profile name if provided
    try {
      const profileUpdates: { full_name?: string; can_hire?: boolean } = { can_hire: true };
      if (input.clientName && input.clientName.trim()) {
        profileUpdates.full_name = input.clientName.trim();
      }
      await supabase.from('profiles').update(profileUpdates).eq('id', user.id);
    } catch (profileUpdateErr) {
      console.warn('Notice updating profile name from job post:', profileUpdateErr);
    }

    // 5. Associate Skills
    if (input.skills && input.skills.length > 0) {
      for (const skillName of input.skills) {
        const slug = skillName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
        // Resolve skill ID
        let skillId: string | null = null;
        const { data: existingSkill } = await supabase
          .from('skills')
          .select('id')
          .eq('slug', slug)
          .maybeSingle();

        if (existingSkill) {
          skillId = existingSkill.id;
        } else {
          const { data: newSkill } = await supabase
            .from('skills')
            .insert({ name: skillName.trim(), slug })
            .select('id')
            .maybeSingle();
          if (newSkill) skillId = newSkill.id;
        }

        if (skillId) {
          await supabase.from('job_skills').insert({
            job_id: insertedJob.id,
            skill_id: skillId,
          });
        }
      }
    }

    // Fetch complete newly created job
    let fullJob: Job | null = null;
    try {
      const jobRes = await getJobById(insertedJob.id);
      fullJob = jobRes.job;
    } catch {
      // Non-blocking fallback
    }

    const finalJob = fullJob || mapSupabaseJobToFrontend(insertedJob as unknown as SupabaseJobRow);

    // Notify client of successful job publication
    createNotification({
      userId: user.id,
      type: 'job_created',
      title: 'Job Successfully Posted',
      message: `Your job listing "${input.title}" is now published and open for proposals.`,
      link: `/jobs/${insertedJob.id}`,
    }).catch(() => {});

    // Dispatch transactional confirmation email to client
    if (user.email) {
      const budgetDisplay =
        input.projectType === 'hourly'
          ? `$${input.budgetMin || 0} - $${input.budgetMax || 0}/hr`
          : `$${input.fixedAmount || input.budgetMax || 0}`;

      const clientName =
        input.clientName ||
        user.user_metadata?.full_name ||
        user.user_metadata?.name ||
        'Client';

      await queueAndDispatchEmail({
        eventType: 'job_posted',
        templateKey: 'job_posted_v1',
        recipientEmail: user.email,
        recipientUserId: user.id,
        subject: `Your job posting "${input.title}" is now live on Workspace`,
        payload: {
          clientName,
          jobTitle: input.title,
          jobId: insertedJob.id,
          category: input.category,
          projectType: input.projectType,
          budget: budgetDisplay,
          skills: input.skills,
          accountState: 'existing_account',
        },
        relatedEntityId: insertedJob.id,
        idempotencyKey: `email:job_posted:${insertedJob.id}:${user.id}`,
        immediate: true,
      }).catch((emailErr) => {
        console.warn('[JOB POSTED EMAIL] Non-fatal dispatch notice:', emailErr);
      });
    }

    return {
      success: true,
      job: finalJob,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'An unexpected error occurred while creating the job.';
    return {
      success: false,
      error: message,
    };
  }
}

/**
 * Update the status of a job (e.g., publish, pause/cancel, complete).
 * Strictly verifies client ownership or company manager authority.
 */
export async function updateJobStatus(
  jobId: string,
  newStatus: 'published' | 'cancelled' | 'draft' | 'completed'
): Promise<{
  success: boolean;
  job?: Job;
  error?: string;
  code?: string;
}> {
  const allowedStatuses = ['published', 'cancelled', 'draft', 'completed'];
  if (!allowedStatuses.includes(newStatus)) {
    return {
      success: false,
      error: `Invalid status "${newStatus}". Must be one of: ${allowedStatuses.join(', ')}`,
      code: 'INVALID_STATUS',
    };
  }

  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return {
      success: false,
      error: 'Authentication required to update job status.',
      code: 'UNAUTHENTICATED',
    };
  }

  try {
    const { data: job, error: fetchError } = await supabase
      .from('jobs')
      .select('id, client_id, company_id, status')
      .eq('id', jobId.trim())
      .maybeSingle();

    if (fetchError || !job) {
      return {
        success: false,
        error: 'Job not found.',
        code: 'NOT_FOUND',
      };
    }

    let isAuthorized = job.client_id === user.id;

    if (!isAuthorized && job.company_id) {
      const { data: member } = await supabase
        .from('company_members')
        .select('role')
        .eq('company_id', job.company_id)
        .eq('user_id', user.id)
        .in('role', ['owner', 'admin', 'hiring_manager'])
        .maybeSingle();

      if (member) isAuthorized = true;
    }

    if (!isAuthorized) {
      return {
        success: false,
        error: 'Unauthorized: You do not have permission to update this job.',
        code: 'FORBIDDEN',
      };
    }

    const { error: updateError } = await supabase
      .from('jobs')
      .update({ status: newStatus })
      .eq('id', jobId.trim());

    if (updateError) {
      return {
        success: false,
        error: `Database error: ${updateError.message}`,
        code: updateError.code,
      };
    }

    const { job: updatedJob } = await getJobById(jobId.trim());

    return {
      success: true,
      job: updatedJob || undefined,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'An error occurred while updating the job.';
    return {
      success: false,
      error: message,
    };
  }
}

export interface UpdateJobBudgetInput {
  projectType?: 'fixed' | 'hourly';
  fixedAmount?: number;
  budgetMin?: number;
  budgetMax?: number;
}

/**
 * Update the budget / price of a job post with client ownership verification.
 */
export async function updateJobBudget(
  jobId: string,
  input: UpdateJobBudgetInput
): Promise<{
  success: boolean;
  job?: Job;
  error?: string;
  code?: string;
}> {
  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return {
      success: false,
      error: 'Authentication required to update job budget.',
      code: 'UNAUTHENTICATED',
    };
  }

  try {
    const { data: job, error: fetchError } = await supabase
      .from('jobs')
      .select('id, client_id, company_id, status, project_type')
      .eq('id', jobId.trim())
      .maybeSingle();

    if (fetchError || !job) {
      return { success: false, error: 'Job not found.', code: 'NOT_FOUND' };
    }

    let isAuthorized = job.client_id === user.id;
    if (!isAuthorized && job.company_id) {
      const { data: member } = await supabase
        .from('company_members')
        .select('role')
        .eq('company_id', job.company_id)
        .eq('user_id', user.id)
        .in('role', ['owner', 'admin', 'hiring_manager'])
        .maybeSingle();
      if (member) isAuthorized = true;
    }

    if (!isAuthorized) {
      return {
        success: false,
        error: 'Unauthorized: You do not have permission to update this job.',
        code: 'FORBIDDEN',
      };
    }

    const updatePayload: Record<string, unknown> = {};

    if (input.projectType) {
      updatePayload.project_type = input.projectType;
    }

    const type = input.projectType || job.project_type;

    if (type === 'fixed') {
      const amount = typeof input.fixedAmount === 'number' ? input.fixedAmount : input.budgetMax;
      if (typeof amount !== 'number' || amount <= 0) {
        return { success: false, error: 'Fixed price budget must be greater than zero.' };
      }
      updatePayload.budget_min = amount;
      updatePayload.budget_max = amount;
    } else {
      const min = typeof input.budgetMin === 'number' ? input.budgetMin : 0;
      const max = typeof input.budgetMax === 'number' ? input.budgetMax : min;
      if (min < 0 || max <= 0 || min > max) {
        return { success: false, error: 'Hourly rate minimum must be less than or equal to maximum.' };
      }
      updatePayload.budget_min = min;
      updatePayload.budget_max = max;
    }

    const { error: updateError } = await supabase
      .from('jobs')
      .update(updatePayload)
      .eq('id', jobId.trim());

    if (updateError) {
      return { success: false, error: updateError.message, code: updateError.code };
    }

    const { job: updatedJob } = await getJobById(jobId.trim());

    return {
      success: true,
      job: updatedJob || undefined,
    };
  } catch (err: unknown) {
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Error updating job budget.',
    };
  }
}

/**
 * Client action to withdraw / cancel a job post.
 */
export async function withdrawJob(jobId: string) {
  return updateJobStatus(jobId, 'cancelled');
}

