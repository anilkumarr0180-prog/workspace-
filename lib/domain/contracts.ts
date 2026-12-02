import type { SupabaseClient } from '@supabase/supabase-js';
import type { Contract, ContractStatus, ProjectType } from '../types';
import { getPublicProfilesMap, type PublicProfileSummary } from './public-profiles';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface GetContractsFilters {
  as?: 'freelancer' | 'client';
  status?: ContractStatus;
  jobId?: string;
  proposalId?: string;
}

export interface ContractsListResult {
  success: boolean;
  contracts: Contract[];
  total: number;
  error?: string;
  code?: string;
}

interface ProfileJoin {
  id?: string;
  full_name?: string | null;
  avatar_url?: string | null;
  title?: string | null;
}

interface CompanyJoin {
  id?: string;
  name?: string | null;
}

export interface SupabaseContractRow {
  id: string;
  proposal_id: string;
  job_id: string;
  client_id: string;
  company_id?: string | null;
  freelancer_id: string;
  contract_type: string;
  title: string;
  hourly_rate?: number | null;
  fixed_price?: number | null;
  weekly_hour_limit?: number | null;
  allow_manual_time: boolean;
  status: string;
  offer_message?: string | null;
  offer_expires_at?: string | null;
  offer_accepted_at?: string | null;
  offer_declined_at?: string | null;
  declined_reason?: string | null;
  created_at: string;
  updated_at: string;
  jobs?: { id?: string; title?: string } | Array<{ id?: string; title?: string }> | null;
  profiles?: ProfileJoin | ProfileJoin[] | null;
  client?: ProfileJoin | ProfileJoin[] | null;
  freelancer?: ProfileJoin | ProfileJoin[] | null;
  companies?: CompanyJoin | CompanyJoin[] | null;
}

export function mapContractRow(
  row: SupabaseContractRow,
  publicProfiles?: Map<string, PublicProfileSummary>
): Contract {
  const jobObj = Array.isArray(row.jobs) ? row.jobs[0] : row.jobs;
  const clientObj = Array.isArray(row.client)
    ? row.client[0]
    : Array.isArray(row.profiles)
    ? row.profiles[0]
    : row.client || row.profiles;
  const freelancerObj = Array.isArray(row.freelancer)
    ? row.freelancer[0]
    : row.freelancer;
  const companyObj = Array.isArray(row.companies)
    ? row.companies[0]
    : row.companies;

  const clientPub = publicProfiles?.get(row.client_id);
  const freelancerPub = publicProfiles?.get(row.freelancer_id);

  return {
    id: row.id,
    proposalId: row.proposal_id,
    jobId: row.job_id,
    jobTitle: jobObj?.title || row.title,
    clientId: row.client_id,
    clientName: clientPub?.fullName || clientObj?.full_name || undefined,
    clientAvatar: clientPub?.avatarUrl ?? clientObj?.avatar_url ?? null,
    companyId: row.company_id || null,
    companyName: companyObj?.name || null,
    freelancerId: row.freelancer_id,
    freelancerName: freelancerPub?.fullName || freelancerObj?.full_name || undefined,
    freelancerAvatar: freelancerPub?.avatarUrl ?? freelancerObj?.avatar_url ?? null,
    freelancerTitle: freelancerPub?.title ?? freelancerObj?.title ?? null,
    contractType: row.contract_type as ProjectType,
    title: row.title,
    hourlyRate:
      row.hourly_rate !== null && row.hourly_rate !== undefined
        ? Number(row.hourly_rate)
        : null,
    fixedPrice:
      row.fixed_price !== null && row.fixed_price !== undefined
        ? Number(row.fixed_price)
        : null,
    weeklyHourLimit:
      row.weekly_hour_limit !== null && row.weekly_hour_limit !== undefined
        ? Number(row.weekly_hour_limit)
        : null,
    allowManualTime: Boolean(row.allow_manual_time),
    status: row.status as ContractStatus,
    offerMessage: row.offer_message || null,
    offerExpiresAt: row.offer_expires_at || null,
    offerAcceptedAt: row.offer_accepted_at || null,
    offerDeclinedAt: row.offer_declined_at || null,
    declinedReason: row.declined_reason || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Fetch list of contracts for the authenticated user (freelancer or client perspective)
 * using a user-scoped Supabase client. Respects RLS and queries only authorized contracts.
 */
export async function getContractsForUser(
  supabase: SupabaseClient,
  userId: string,
  filters: GetContractsFilters = {}
): Promise<ContractsListResult> {
  if (!userId) {
    return {
      success: false,
      contracts: [],
      total: 0,
      error: 'Authentication required to view contracts.',
      code: 'UNAUTHENTICATED',
    };
  }

  try {
    let query = supabase
      .from('contracts')
      .select(
        `
        id,
        proposal_id,
        job_id,
        client_id,
        company_id,
        freelancer_id,
        contract_type,
        title,
        hourly_rate,
        fixed_price,
        weekly_hour_limit,
        allow_manual_time,
        status,
        offer_message,
        offer_expires_at,
        offer_accepted_at,
        offer_declined_at,
        declined_reason,
        created_at,
        updated_at,
        jobs (id, title),
        companies (id, name)
      `,
        { count: 'exact' }
      );

    if (filters.as === 'freelancer') {
      query = query.eq('freelancer_id', userId);
    } else if (filters.as === 'client') {
      const { data: userCompanies } = await supabase
        .from('company_members')
        .select('company_id')
        .eq('user_id', userId)
        .in('role', ['owner', 'admin', 'hiring_manager']);

      const companyIds = (userCompanies || []).map((c) => c.company_id);

      if (companyIds.length > 0) {
        query = query.or(
          `client_id.eq.${userId},company_id.in.(${companyIds.join(',')})`
        );
      } else {
        query = query.eq('client_id', userId);
      }
    }

    if (filters.status) {
      query = query.eq('status', filters.status);
    }

    if (filters.jobId) {
      if (!UUID_REGEX.test(filters.jobId.trim())) {
        return { success: true, contracts: [], total: 0 };
      }
      query = query.eq('job_id', filters.jobId.trim());
    }

    if (filters.proposalId) {
      if (!UUID_REGEX.test(filters.proposalId.trim())) {
        return { success: true, contracts: [], total: 0 };
      }
      query = query.eq('proposal_id', filters.proposalId.trim());
    }

    query = query.order('created_at', { ascending: false });

    const { data, count, error } = await query;

    if (error) {
      return {
        success: false,
        contracts: [],
        total: 0,
        error: `Database error: ${error.message}`,
        code: error.code,
      };
    }

    const rows = (data as unknown as SupabaseContractRow[]) || [];
    const publicProfiles = await getPublicProfilesMap(
      supabase,
      rows.flatMap((r) => [r.client_id, r.freelancer_id])
    );
    const mapped = rows.map((row) => mapContractRow(row, publicProfiles));

    return {
      success: true,
      contracts: mapped,
      total: count ?? mapped.length,
    };
  } catch (err: unknown) {
    const message =
      err instanceof Error
        ? err.message
        : 'An error occurred while fetching contracts.';
    return {
      success: false,
      contracts: [],
      total: 0,
      error: message,
    };
  }
}
