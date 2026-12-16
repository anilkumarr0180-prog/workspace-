'use server';

import { createClient } from '@/lib/supabase/server';
import {
  getFreelancersWithClient,
  getFeaturedFreelancersWithClient,
  getFreelancerByUsernameWithClient,
  type GetFreelancersResult,
  type FreelancerQueryFilters,
  type GetFreelancerByUsernameResult,
} from '@/lib/domain/freelancers';
import type { PublicFreelancer } from '@/lib/types';

export type {
  GetFreelancersResult,
  FreelancerQueryFilters,
  GetFreelancerByUsernameResult,
};

/**
 * Server Action: Fetches real eligible freelancer profiles from Supabase.
 * Respects RLS and privacy rules, fetching only public-facing fields.
 */
export async function getFreelancers(
  filters: FreelancerQueryFilters = {}
): Promise<GetFreelancersResult> {
  const supabase = await createClient();
  return getFreelancersWithClient(supabase, filters);
}

/**
 * Server Action: Fetches featured freelancers (top rated) from Supabase.
 */
export async function getFeaturedFreelancers(
  limit = 6
): Promise<{ freelancers: PublicFreelancer[]; source: 'supabase' | 'fallback'; error?: string | null }> {
  const supabase = await createClient();
  return getFeaturedFreelancersWithClient(supabase, limit);
}

/**
 * Server Action: Fetches a single public freelancer profile by username.
 * Respects RLS and returns null if not found, not eligible, or suspended.
 */
export async function getFreelancerByUsername(
  username: string
): Promise<GetFreelancerByUsernameResult> {
  const supabase = await createClient();
  return getFreelancerByUsernameWithClient(supabase, username);
}
