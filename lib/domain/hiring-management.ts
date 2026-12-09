import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { Contract } from '../types';
import { mapContractRow, type SupabaseContractRow } from './contracts';
import { getPublicProfilesMap } from './public-profiles';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const HIRING_COMPANY_ROLES = new Set(['owner', 'admin', 'hiring_manager']);

export const CreateContractOfferParamsSchema = z
  .object({
    proposalId: z.string().uuid('Valid proposal ID is required.'),
    contractType: z.enum(['hourly', 'fixed']),
    title: z.string().trim().min(3).max(200).optional(),
    hourlyRate: z.number().positive('Hourly rate must be greater than 0.').max(10_000).optional(),
    fixedPrice: z.number().positive('Fixed price must be greater than 0.').max(10_000_000).optional(),
    weeklyHourLimit: z.number().int().min(1).max(168).optional(),
    allowManualTime: z.boolean().optional().default(true),
    offerMessage: z.string().trim().max(2000).optional(),
  })
  .strict();

export const AcceptContractOfferParamsSchema = z
  .object({
    contractId: z.string().uuid('Valid contract ID is required.'),
  })
  .strict();

export const DeclineContractOfferParamsSchema = z
  .object({
    contractId: z.string().uuid('Valid contract ID is required.'),
    reason: z.string().trim().max(1000).optional(),
  })
  .strict();

export type CreateContractOfferParams = z.infer<typeof CreateContractOfferParamsSchema>;

async function fetchContractSummary(
  supabase: SupabaseClient,
  contractId: string
): Promise<Contract | undefined> {
  const { data } = await supabase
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
      updated_at
    `
    )
    .eq('id', contractId)
    .maybeSingle();

  if (!data) return undefined;

  const row = data as unknown as SupabaseContractRow;
  const profiles = await getPublicProfilesMap(supabase, [
    row.client_id,
    row.freelancer_id,
  ]);

  return mapContractRow(row, profiles);
}

/**
 * Client-only: create a formal contract offer for a proposal via the atomic
 * `create_contract_offer` PostgreSQL RPC using the user-scoped Supabase client.
 */
export async function createContractOfferWithClient(
  supabase: SupabaseClient,
  userId: string,
  input: CreateContractOfferParams
): Promise<{
  success: boolean;
  contractId?: string;
  status?: string;
  contract?: Contract;
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return { success: false, error: 'Authentication required.', code: 'UNAUTHENTICATED' };
  }

  const parsed = CreateContractOfferParamsSchema.safeParse(input);
  if (!parsed.success) {
    return {
      success: false,
      error: parsed.error.issues.map((i) => i.message).join(' '),
      code: 'VALIDATION_ERROR',
    };
  }

  const data = parsed.data;

  if (data.contractType === 'hourly' && (!data.hourlyRate || data.hourlyRate <= 0)) {
    return {
      success: false,
      error: 'Hourly contract offers require a positive hourlyRate.',
      code: 'VALIDATION_ERROR',
    };
  }
  if (data.contractType === 'fixed' && (!data.fixedPrice || data.fixedPrice <= 0)) {
    return {
      success: false,
      error: 'Fixed-price contract offers require a positive fixedPrice.',
      code: 'VALIDATION_ERROR',
    };
  }

  // Validate proposal & job ownership/permissions before calling RPC
  const { data: proposal, error: propErr } = await supabase
    .from('proposals')
    .select('id, job_id, freelancer_id, status')
    .eq('id', data.proposalId)
    .maybeSingle();

  if (propErr) {
    return { success: false, error: propErr.message, code: 'DATABASE_ERROR' };
  }
  if (!proposal) {
    return {
      success: false,
      error: 'Proposal not found or not accessible.',
      code: 'NOT_FOUND',
    };
  }

  if (proposal.status === 'rejected' || proposal.status === 'withdrawn') {
    return {
      success: false,
      error: `Cannot create a contract offer for a proposal in "${proposal.status}" status.`,
      code: 'INVALID_STATE_TRANSITION',
    };
  }

  const { data: job, error: jobErr } = await supabase
    .from('jobs')
    .select('id, client_id, company_id, title, status')
    .eq('id', proposal.job_id)
    .maybeSingle();

  if (jobErr) {
    return { success: false, error: jobErr.message, code: 'DATABASE_ERROR' };
  }
  if (!job) {
    return { success: false, error: 'Parent job not found.', code: 'NOT_FOUND' };
  }

  let isClientManager = job.client_id === userId;
  if (!isClientManager && job.company_id) {
    const { data: member } = await supabase
      .from('company_members')
      .select('role')
      .eq('company_id', job.company_id)
      .eq('user_id', userId)
      .maybeSingle();
    if (member && HIRING_COMPANY_ROLES.has(String(member.role))) {
      isClientManager = true;
    }
  }

  if (!isClientManager) {
    return {
      success: false,
      error: 'Only the job owner or an authorized company hiring manager can send a contract offer.',
      code: 'FORBIDDEN',
    };
  }

  const { data: existingContract } = await supabase
    .from('contracts')
    .select('id, status')
    .eq('proposal_id', data.proposalId)
    .in('status', ['pending_offer', 'active'])
    .maybeSingle();

  if (existingContract) {
    return {
      success: false,
      error: `A contract (${existingContract.status}) already exists for this proposal.`,
      code: 'CONTRACT_EXISTS',
    };
  }

  const { data: contractId, error: rpcError } = await supabase.rpc('create_contract_offer', {
    p_proposal_id: data.proposalId,
    p_contract_type: data.contractType,
    p_title: data.title || null,
    p_hourly_rate: data.contractType === 'hourly' ? data.hourlyRate : null,
    p_fixed_price: data.contractType === 'fixed' ? data.fixedPrice : null,
    p_weekly_hour_limit:
      data.contractType === 'hourly' ? (data.weeklyHourLimit ?? 40) : null,
    p_allow_manual_time: data.allowManualTime ?? true,
    p_offer_message: data.offerMessage || null,
  });

  if (rpcError || !contractId) {
    return {
      success: false,
      error: rpcError?.message || 'Failed to create contract offer.',
      code: rpcError?.code === '42501' ? 'FORBIDDEN' : 'DATABASE_ERROR',
    };
  }

  const createdId = String(contractId);
  const contract = await fetchContractSummary(supabase, createdId);

  return {
    success: true,
    contractId: createdId,
    status: contract?.status || 'pending_offer',
    contract,
  };
}

/**
 * Freelancer-only: accept a pending contract offer via the atomic
 * `accept_contract_offer` PostgreSQL RPC using the user-scoped Supabase client.
 */
export async function acceptContractOfferWithClient(
  supabase: SupabaseClient,
  userId: string,
  contractId: string
): Promise<{
  success: boolean;
  contractId?: string;
  status?: string;
  contract?: Contract;
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return { success: false, error: 'Authentication required.', code: 'UNAUTHENTICATED' };
  }
  if (!contractId || !UUID_REGEX.test(contractId.trim())) {
    return { success: false, error: 'Invalid contract ID.', code: 'VALIDATION_ERROR' };
  }

  const trimmedId = contractId.trim();
  const { data: existing, error: fetchErr } = await supabase
    .from('contracts')
    .select('id, freelancer_id, status')
    .eq('id', trimmedId)
    .maybeSingle();

  if (fetchErr) {
    return { success: false, error: fetchErr.message, code: 'DATABASE_ERROR' };
  }
  if (!existing) {
    return {
      success: false,
      error: 'Contract offer not found or not accessible.',
      code: 'NOT_FOUND',
    };
  }

  if (existing.freelancer_id !== userId) {
    return {
      success: false,
      error: 'Only the invited freelancer can accept this contract offer.',
      code: 'FORBIDDEN',
    };
  }

  if (existing.status !== 'pending_offer') {
    return {
      success: false,
      error: `This offer is in status "${existing.status}" and cannot be accepted.`,
      code: 'INVALID_STATE_TRANSITION',
    };
  }

  const { error: rpcError } = await supabase.rpc('accept_contract_offer', {
    p_contract_id: trimmedId,
  });

  if (rpcError) {
    return {
      success: false,
      error: rpcError.message,
      code: rpcError.code === '42501' ? 'FORBIDDEN' : 'DATABASE_ERROR',
    };
  }

  const contract = await fetchContractSummary(supabase, trimmedId);

  return {
    success: true,
    contractId: trimmedId,
    status: contract?.status || 'active',
    contract,
  };
}

/**
 * Freelancer-only: decline a pending contract offer via the atomic
 * `decline_contract_offer` PostgreSQL RPC using the user-scoped Supabase client.
 */
export async function declineContractOfferWithClient(
  supabase: SupabaseClient,
  userId: string,
  contractId: string,
  reason?: string
): Promise<{
  success: boolean;
  contractId?: string;
  status?: string;
  contract?: Contract;
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return { success: false, error: 'Authentication required.', code: 'UNAUTHENTICATED' };
  }
  if (!contractId || !UUID_REGEX.test(contractId.trim())) {
    return { success: false, error: 'Invalid contract ID.', code: 'VALIDATION_ERROR' };
  }

  const trimmedId = contractId.trim();
  const { data: existing, error: fetchErr } = await supabase
    .from('contracts')
    .select('id, freelancer_id, status')
    .eq('id', trimmedId)
    .maybeSingle();

  if (fetchErr) {
    return { success: false, error: fetchErr.message, code: 'DATABASE_ERROR' };
  }
  if (!existing) {
    return {
      success: false,
      error: 'Contract offer not found or not accessible.',
      code: 'NOT_FOUND',
    };
  }

  if (existing.freelancer_id !== userId) {
    return {
      success: false,
      error: 'Only the invited freelancer can decline this contract offer.',
      code: 'FORBIDDEN',
    };
  }

  if (existing.status !== 'pending_offer') {
    return {
      success: false,
      error: `This offer is in status "${existing.status}" and cannot be declined.`,
      code: 'INVALID_STATE_TRANSITION',
    };
  }

  const { error: rpcError } = await supabase.rpc('decline_contract_offer', {
    p_contract_id: trimmedId,
    p_reason: reason?.trim() || null,
  });

  if (rpcError) {
    return {
      success: false,
      error: rpcError.message,
      code: rpcError.code === '42501' ? 'FORBIDDEN' : 'DATABASE_ERROR',
    };
  }

  const contract = await fetchContractSummary(supabase, trimmedId);

  return {
    success: true,
    contractId: trimmedId,
    status: contract?.status || 'declined',
    contract,
  };
}
