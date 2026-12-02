import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  Job,
  ProjectType,
  ExperienceLevel,
  ProjectDuration,
  ClientInfo,
} from '../types';
import { INITIAL_JOBS } from '../mock-data';
import { getPublicProfilesMap, type PublicProfileSummary } from './public-profiles';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface GetJobsFilters {
  query?: string;
  category?: string;
  projectType?: string;
  experienceLevel?: string;
  minBudget?: number;
  page?: number;
  limit?: number;
  sortBy?: 'newest' | 'budget_high' | 'proposals_low';
}

export interface GetJobsResult {
  jobs: Job[];
  total: number;
  source: 'supabase' | 'fallback';
  page: number;
  limit: number;
  error?: string;
}

export interface ProfileJoin {
  id?: string;
  full_name?: string | null;
  avatar_url?: string | null;
  rating?: number | null;
  review_count?: number | null;
  total_spent?: number | null;
  created_at?: string | null;
  company_name?: string | null;
}

export interface CompanyJoin {
  id?: string;
  name?: string | null;
  location?: string | null;
}

export interface CategoryJoin {
  id?: string;
  name?: string | null;
  slug?: string | null;
}

export interface SupabaseJobRow {
  id: string;
  client_id: string;
  company_id?: string | null;
  category_id?: string | null;
  title: string;
  description: string;
  project_type: string;
  budget_min?: number | null;
  budget_max?: number | null;
  experience_level: string;
  duration: string;
  status: string;
  proposals_count?: number | null;
  is_featured?: boolean | null;
  created_at: string;
  updated_at?: string;
  responsibilities?: string[] | null;
  deliverables?: string[] | null;
  profiles?: ProfileJoin | ProfileJoin[] | null;
  companies?: CompanyJoin | CompanyJoin[] | null;
  categories?: CategoryJoin | CategoryJoin[] | null;
  job_skills?: Array<{
    skills?: {
      id?: string;
      name?: string | null;
      slug?: string | null;
    } | null;
  }> | null;
}

function formatTimeAgo(date: Date): string {
  const now = new Date();
  const diffSec = Math.floor((now.getTime() - date.getTime()) / 1000);
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  return `${diffDays}d ago`;
}

/**
 * Maps a raw Supabase job row with joins to the standard Job interface.
 */
export function mapSupabaseJobToFrontend(
  row: SupabaseJobRow,
  publicProfile?: PublicProfileSummary | null
): Job {
  const profileRaw = row.profiles;
  const profile: ProfileJoin = Array.isArray(profileRaw)
    ? profileRaw[0] || {}
    : profileRaw || {};

  const companyRaw = row.companies;
  const company: CompanyJoin | null = Array.isArray(companyRaw)
    ? companyRaw[0] || null
    : companyRaw || null;

  const categoryRaw = row.categories;
  const categoryObj: CategoryJoin | null = Array.isArray(categoryRaw)
    ? categoryRaw[0] || null
    : categoryRaw || null;
  const categoryName = categoryObj?.name || 'Development & IT';

  const skillsList: string[] = Array.isArray(row.job_skills)
    ? row.job_skills
        .map((js) => js.skills?.name)
        .filter((name): name is string => Boolean(name))
    : [];

  const reviewCount = publicProfile ? publicProfile.reviewCount : Number(profile.review_count) || 0;
  const ratingVal = publicProfile
    ? publicProfile.rating
    : profile.rating !== null && profile.rating !== undefined
    ? Number(profile.rating)
    : null;
  const totalSpentVal = publicProfile ? undefined : Number(profile.total_spent) || 0;
  const paymentVerified = publicProfile ? publicProfile.paymentVerified : (totalSpentVal ?? 0) > 0;
  const memberSinceRaw = publicProfile ? publicProfile.createdAt : profile.created_at;

  const clientInfo: ClientInfo = {
    id: row.client_id,
    name: publicProfile?.fullName || profile.full_name || 'Client',
    companyName: company?.name || undefined,
    location: company?.location || 'Remote / Worldwide',
    rating: reviewCount > 0 && ratingVal !== null ? ratingVal : null,
    reviewCount,
    totalSpent: totalSpentVal,
    spendTier: publicProfile?.spendTier ?? null,
    paymentVerified,
    memberSince: memberSinceRaw
      ? new Date(memberSinceRaw).toLocaleDateString('en-US', {
          month: 'long',
          year: 'numeric',
        })
      : 'Recent Member',
    hireRate: null,
    openJobsCount: null,
  };

  const projectType = row.project_type as ProjectType;

  return {
    id: row.id,
    title: row.title,
    category: categoryName,
    description: row.description,
    responsibilities: row.responsibilities || [],
    deliverables: row.deliverables || [],
    projectType,
    budget: {
      type: projectType,
      fixedAmount: projectType === 'fixed' ? Number(row.budget_min) : undefined,
      hourlyMin: projectType === 'hourly' ? Number(row.budget_min) : undefined,
      hourlyMax: projectType === 'hourly' ? Number(row.budget_max) : undefined,
    },
    experienceLevel: row.experience_level as ExperienceLevel,
    duration: row.duration as ProjectDuration,
    skills: skillsList,
    client: clientInfo,
    postedAt: row.created_at ? formatTimeAgo(new Date(row.created_at)) : 'Recently',
    proposalCount: Number(row.proposals_count) || 0,
    interviewingCount: 0,
    invitesCount: 0,
    isFeatured: Boolean(row.is_featured),
  };
}

function getFilteredFallbackJobs(
  filters: GetJobsFilters,
  page: number,
  limit: number
): GetJobsResult {
  let list = [...INITIAL_JOBS];

  if (filters.query && filters.query.trim()) {
    const q = filters.query.toLowerCase().trim();
    list = list.filter(
      (j) =>
        j.title.toLowerCase().includes(q) ||
        j.description.toLowerCase().includes(q) ||
        j.skills.some((s) => s.toLowerCase().includes(q))
    );
  }

  if (filters.category && filters.category !== 'all') {
    list = list.filter((j) => j.category === filters.category);
  }

  if (filters.projectType && filters.projectType !== 'all') {
    list = list.filter((j) => j.projectType === filters.projectType);
  }

  if (filters.experienceLevel && filters.experienceLevel !== 'all') {
    list = list.filter((j) => j.experienceLevel === filters.experienceLevel);
  }

  if (filters.minBudget && filters.minBudget > 0) {
    list = list.filter((j) => {
      const b =
        j.budget.type === 'fixed'
          ? j.budget.fixedAmount || 0
          : j.budget.hourlyMax || 0;
      return b >= (filters.minBudget || 0);
    });
  }

  if (filters.sortBy === 'budget_high') {
    list.sort((a, b) => {
      const valA =
        a.budget.type === 'fixed'
          ? a.budget.fixedAmount || 0
          : (a.budget.hourlyMax || 0) * 40;
      const valB =
        b.budget.type === 'fixed'
          ? b.budget.fixedAmount || 0
          : (b.budget.hourlyMax || 0) * 40;
      return valB - valA;
    });
  } else if (filters.sortBy === 'proposals_low') {
    list.sort((a, b) => a.proposalCount - b.proposalCount);
  }

  const total = list.length;
  const paginated = list.slice((page - 1) * limit, page * limit);

  return {
    jobs: paginated,
    total,
    source: 'fallback',
    page,
    limit,
  };
}

/**
 * Fetch published jobs with search, filtering, and pagination using a provided Supabase client.
 * Next.js callers may pass `allowFallback: true` (default) to preserve demo fallback behavior;
 * MCP callers should pass `allowFallback: false` so database errors surface cleanly.
 */
export async function searchJobsWithClient(
  supabase: SupabaseClient,
  filters: GetJobsFilters = {},
  options: { allowFallback?: boolean } = {}
): Promise<GetJobsResult> {
  const allowFallback = options.allowFallback ?? true;
  const page = Math.max(1, filters.page || 1);
  const limit = Math.min(50, Math.max(1, filters.limit || 20));
  const offset = (page - 1) * limit;

  try {
    let query = supabase
      .from('jobs')
      .select(
        `
        id,
        client_id,
        company_id,
        category_id,
        title,
        description,
        project_type,
        budget_min,
        budget_max,
        experience_level,
        duration,
        status,
        proposals_count,
        is_featured,
        created_at,
        updated_at,
        companies (id, name, location),
        categories (id, name, slug),
        job_skills (skills (id, name, slug))
      `,
        { count: 'exact' }
      )
      .eq('status', 'published');

    if (filters.query && filters.query.trim()) {
      const q = filters.query.trim();
      query = query.or(`title.ilike.%${q}%,description.ilike.%${q}%`);
    }

    if (filters.category && filters.category !== 'all') {
      const { data: catRecord } = await supabase
        .from('categories')
        .select('id')
        .or(`name.eq."${filters.category}",slug.eq."${filters.category}"`)
        .maybeSingle();

      if (catRecord) {
        query = query.eq('category_id', catRecord.id);
      }
    }

    if (filters.projectType && filters.projectType !== 'all') {
      query = query.eq('project_type', filters.projectType);
    }

    if (filters.experienceLevel && filters.experienceLevel !== 'all') {
      query = query.eq('experience_level', filters.experienceLevel);
    }

    if (filters.minBudget && filters.minBudget > 0) {
      query = query.gte('budget_min', filters.minBudget);
    }

    if (filters.sortBy === 'budget_high') {
      query = query.order('budget_min', { ascending: false });
    } else if (filters.sortBy === 'proposals_low') {
      query = query.order('proposals_count', { ascending: true });
    } else {
      query = query.order('created_at', { ascending: false });
    }

    query = query.range(offset, offset + limit - 1);

    const { data, count, error } = await query;

    if (error) {
      if (allowFallback) {
        return getFilteredFallbackJobs(filters, page, limit);
      }
      return {
        jobs: [],
        total: 0,
        source: 'supabase',
        page,
        limit,
        error: error.message,
      };
    }

    if (data) {
      const rows = data as unknown as SupabaseJobRow[];
      const publicProfiles = await getPublicProfilesMap(
        supabase,
        rows.map((r) => r.client_id)
      );
      const mappedJobs = rows.map((row) =>
        mapSupabaseJobToFrontend(row, publicProfiles.get(row.client_id))
      );
      return {
        jobs: mappedJobs,
        total: count ?? mappedJobs.length,
        source: 'supabase',
        page,
        limit,
      };
    }

    return allowFallback
      ? getFilteredFallbackJobs(filters, page, limit)
      : { jobs: [], total: 0, source: 'supabase', page, limit };
  } catch (err: unknown) {
    if (allowFallback) {
      return getFilteredFallbackJobs(filters, page, limit);
    }
    return {
      jobs: [],
      total: 0,
      source: 'supabase',
      page,
      limit,
      error: err instanceof Error ? err.message : 'Failed to search jobs.',
    };
  }
}

/**
 * Fetch a single job by ID using a provided Supabase client (RLS enforced).
 */
export async function getJobByIdWithClient(
  supabase: SupabaseClient,
  id: string,
  options: { allowFallback?: boolean } = {}
): Promise<{
  job: Job | null;
  source: 'supabase' | 'fallback';
  error?: string;
}> {
  const allowFallback = options.allowFallback ?? true;

  if (!id || (!allowFallback && !UUID_REGEX.test(id.trim()))) {
    return { job: null, source: 'supabase', error: 'Invalid job ID format.' };
  }

  try {
    const { data, error } = await supabase
      .from('jobs')
      .select(
        `
        id,
        client_id,
        company_id,
        category_id,
        title,
        description,
        project_type,
        budget_min,
        budget_max,
        experience_level,
        duration,
        status,
        proposals_count,
        is_featured,
        created_at,
        updated_at,
        companies (id, name, location),
        categories (id, name, slug),
        job_skills (skills (id, name, slug))
      `
      )
      .eq('id', id)
      .maybeSingle();

    if (!error && data) {
      let proposalsCount = Number(data.proposals_count) || 0;
      let interviewingCount = 0;

      const [pCountRes, iCountRes, publicProfiles] = await Promise.all([
        supabase
          .from('proposals')
          .select('id', { count: 'exact', head: true })
          .eq('job_id', id)
          .then((r) => r, () => ({ count: null })),
        supabase
          .from('proposals')
          .select('id', { count: 'exact', head: true })
          .eq('job_id', id)
          .eq('status', 'interviewing')
          .then((r) => r, () => ({ count: null })),
        getPublicProfilesMap(supabase, [data.client_id]),
      ]);

      if (pCountRes.count !== null && pCountRes.count !== undefined) {
        proposalsCount = pCountRes.count;
      }
      if (iCountRes.count !== null && iCountRes.count !== undefined) {
        interviewingCount = iCountRes.count;
      }

      const mappedJob = mapSupabaseJobToFrontend(
        data as unknown as SupabaseJobRow,
        publicProfiles.get(data.client_id)
      );
      mappedJob.proposalCount = proposalsCount;
      mappedJob.interviewingCount = interviewingCount;
      mappedJob.invitesCount = 0;

      return { job: mappedJob, source: 'supabase' };
    }

    if (!error && !data) {
      if (allowFallback) {
        const fallback = INITIAL_JOBS.find((j) => j.id === id);
        if (fallback) {
          return { job: fallback, source: 'fallback' };
        }
      }
      return { job: null, source: 'supabase' };
    }

    if (error && !allowFallback) {
      return { job: null, source: 'supabase', error: error.message };
    }
  } catch (err: unknown) {
    if (!allowFallback) {
      return {
        job: null,
        source: 'supabase',
        error: err instanceof Error ? err.message : 'Failed to fetch job details.',
      };
    }
  }

  const fallback = allowFallback
    ? INITIAL_JOBS.find((j) => j.id === id) || null
    : null;
  return { job: fallback, source: allowFallback ? 'fallback' : 'supabase' };
}

/**
 * Determine the authenticated viewer's relationship to a job (owner or applicant).
 */
export async function getJobViewerContext(
  supabase: SupabaseClient,
  jobId: string,
  userId: string,
  clientId?: string
): Promise<{ isOwner: boolean; hasApplied: boolean }> {
  const isOwner = Boolean(clientId && clientId === userId);
  if (!userId || !UUID_REGEX.test(jobId.trim())) {
    return { isOwner, hasApplied: false };
  }

  const { data } = await supabase
    .from('proposals')
    .select('id')
    .eq('job_id', jobId)
    .eq('freelancer_id', userId)
    .maybeSingle();

  return {
    isOwner,
    hasApplied: Boolean(data?.id),
  };
}
