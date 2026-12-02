'use server';

import { createClient } from '@/lib/supabase/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Freelancer, PublicFreelancer, TaxonomySkill } from '@/lib/types';
import { INITIAL_FREELANCERS } from '@/lib/mock-data';

interface DbSkillJoin {
  profile_id?: string;
  skills: {
    id: string;
    name: string;
    slug: string;
  } | null;
}

interface DbProfileRow {
  id: string;
  username: string;
  full_name: string;
  avatar_url: string | null;
  title: string | null;
  bio: string | null;
  hourly_rate: number | null;
  rating: number;
  review_count: number;
  earnings_tier?: string | null;
  created_at: string;
  freelancer_skills?: DbSkillJoin[] | null;
}

async function fetchFreelancerSkillsMap(
  supabase: SupabaseClient,
  profileIds: string[]
): Promise<Map<string, TaxonomySkill[]>> {
  const map = new Map<string, TaxonomySkill[]>();
  if (profileIds.length === 0) return map;

  const { data } = await supabase
    .from('freelancer_skills')
    .select('profile_id, skills (id, name, slug)')
    .in('profile_id', profileIds);

  if (!Array.isArray(data)) return map;

  for (const row of data as unknown as DbSkillJoin[]) {
    if (!row.profile_id || !row.skills?.id || !row.skills?.name) continue;
    const list = map.get(row.profile_id) || [];
    list.push(row.skills);
    map.set(row.profile_id, list);
  }
  return map;
}

export interface GetFreelancersResult {
  freelancers: Freelancer[];
  total: number;
  source: 'supabase' | 'fallback';
  error?: string | null;
}

export interface FreelancerQueryFilters {
  query?: string;
  category?: string;
  badge?: string;
  minRate?: number;
  maxRate?: number;
  availability?: string;
  sortBy?: 'rating' | 'rate_low' | 'rate_high' | 'success_score' | 'hourly_rate_low' | 'hourly_rate_high';
  limit?: number;
  page?: number;
}

/**
 * Maps a real database profile row into the standard Freelancer interface.
 */
function mapProfileRowToFreelancer(
  row: DbProfileRow,
  skillsFromMap?: TaxonomySkill[]
): Freelancer {
  const skillsList: string[] = skillsFromMap
    ? skillsFromMap.map((s) => s.name)
    : Array.isArray(row.freelancer_skills)
    ? row.freelancer_skills
        .map((fs) => fs.skills?.name)
        .filter((name): name is string => Boolean(name))
    : [];

  const hourlyRate = row.hourly_rate ? Number(row.hourly_rate) : 0;
  const rating = row.rating ? Number(row.rating) : 5.0;
  const reviewCount = row.review_count ? Number(row.review_count) : 0;
  const totalEarningsFormatted = row.earnings_tier || '$0';

  const jobSuccessScore = reviewCount > 0 ? (rating >= 4.8 ? 100 : Math.round(rating * 20)) : 100;

  let badge: 'top_rated' | 'top_rated_plus' | 'rising_talent' = 'rising_talent';
  if (rating >= 4.9 && reviewCount >= 3) {
    badge = 'top_rated_plus';
  } else if (rating >= 4.7 && reviewCount >= 1) {
    badge = 'top_rated';
  }

  // Fallback avatar using user initials if avatar_url is missing
  const displayName = row.full_name || row.username || 'Specialist';
  const avatarUrl =
    row.avatar_url && row.avatar_url.trim().length > 0
      ? row.avatar_url
      : `https://ui-avatars.com/api/?name=${encodeURIComponent(displayName)}&background=random&color=fff&size=256&bold=true`;

  return {
    id: row.id,
    username: row.username,
    name: row.full_name,
    avatarUrl,
    title: row.title || 'Independent Specialist',
    tagline: row.title || 'Specialized Marketplace Talent',
    bio: row.bio || 'Available for freelance contracts and project collaboration on Workspace.',
    hourlyRate,
    rating,
    reviewCount,
    jobSuccessScore,
    badge,
    location: 'Remote / Global',
    localTime: 'Flexible Timezone',
    totalEarnings: totalEarningsFormatted,
    earningsTier: row.earnings_tier ?? null,
    hoursWorked: Math.max(10, reviewCount * 20),
    completedJobsCount: Math.max(reviewCount, row.earnings_tier && row.earnings_tier !== '$0' ? 1 : 0),
    primaryCategory: 'Development & IT',
    skills: skillsList.length > 0 ? skillsList : ['General Specialist'],
    availability: 'Available now',
    englishLevel: 'Fluent',
    portfolio: [],
    experience: [],
    education: [],
    reviews: [],
  };
}

/**
 * Server Action: Fetches real eligible freelancer profiles from Supabase.
 * Respects RLS and privacy rules, fetching only public-facing fields.
 */
export async function getFreelancers(filters: FreelancerQueryFilters = {}): Promise<GetFreelancersResult> {
  try {
    const supabase = await createClient();

    let query = supabase
      .from('public_profiles')
      .select(
        `
        id,
        username,
        full_name,
        avatar_url,
        title,
        bio,
        hourly_rate,
        rating,
        review_count,
        earnings_tier,
        created_at
      `,
        { count: 'exact' }
      )
      .eq('can_work', true);

    // Keyword search across profile text fields
    if (filters.query && filters.query.trim()) {
      const q = filters.query.trim();
      query = query.or(`full_name.ilike.%${q}%,username.ilike.%${q}%,title.ilike.%${q}%,bio.ilike.%${q}%`);
    }

    // Hourly rate bounds
    if (filters.minRate && filters.minRate > 0) {
      query = query.gte('hourly_rate', filters.minRate);
    }
    if (filters.maxRate && filters.maxRate > 0) {
      query = query.lte('hourly_rate', filters.maxRate);
    }

    // Sort order
    if (filters.sortBy === 'rate_low' || filters.sortBy === 'hourly_rate_low') {
      query = query.order('hourly_rate', { ascending: true, nullsFirst: false });
    } else if (filters.sortBy === 'rate_high' || filters.sortBy === 'hourly_rate_high') {
      query = query.order('hourly_rate', { ascending: false, nullsFirst: false });
    } else {
      query = query.order('rating', { ascending: false }).order('review_count', { ascending: false });
    }

    const limit = filters.limit ? Math.min(Math.max(filters.limit, 1), 50) : 20;
    const page = filters.page && filters.page > 0 ? filters.page : 1;
    const offset = (page - 1) * limit;

    query = query.range(offset, offset + limit - 1);

    const { data, count, error } = await query;

    if (error) {
      console.warn('Supabase query error for freelancers:', error.message);
      return {
        freelancers: INITIAL_FREELANCERS,
        total: INITIAL_FREELANCERS.length,
        source: 'fallback',
        error: error.message,
      };
    }

    if (data) {
      const rows = data as unknown as DbProfileRow[];
      const skillsMap = await fetchFreelancerSkillsMap(
        supabase,
        rows.map((r) => r.id)
      );
      let mapped = rows.map((row) =>
        mapProfileRowToFreelancer(row, skillsMap.get(row.id) || [])
      );

      // In-memory category filter if requested
      if (filters.category && filters.category !== 'all') {
        const catLower = filters.category.toLowerCase();
        mapped = mapped.filter(
          (f) =>
            f.primaryCategory.toLowerCase() === catLower ||
            f.skills.some((s) => s.toLowerCase().includes(catLower))
        );
      }

      // If database returned genuine records
      if (mapped.length > 0 || (count !== null && count === 0)) {
        return {
          freelancers: mapped,
          total: count ?? mapped.length,
          source: 'supabase',
          error: null,
        };
      }
    }

    return {
      freelancers: INITIAL_FREELANCERS,
      total: INITIAL_FREELANCERS.length,
      source: 'fallback',
      error: null,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error loading freelancers';
    return {
      freelancers: INITIAL_FREELANCERS,
      total: INITIAL_FREELANCERS.length,
      source: 'fallback',
      error: message,
    };
  }
}

/**
 * Server Action: Fetches featured freelancers (top rated) from Supabase.
 */
export async function getFeaturedFreelancers(limit = 6): Promise<{ freelancers: PublicFreelancer[]; source: 'supabase' | 'fallback'; error?: string | null }> {
  try {
    const supabase = await createClient();

    const { data, error } = await supabase
      .from('public_profiles')
      .select(`
        id,
        username,
        full_name,
        avatar_url,
        title,
        bio,
        hourly_rate,
        rating,
        review_count,
        earnings_tier,
        created_at
      `)
      .eq('can_work', true)
      .order('rating', { ascending: false })
      .order('review_count', { ascending: false })
      .limit(limit);

    if (error) {
      console.warn('Error fetching featured freelancers from Supabase:', error.message);
      return {
        freelancers: [],
        source: 'fallback',
        error: error.message,
      };
    }

    if (!data || data.length === 0) {
      return {
        freelancers: [],
        source: 'supabase',
        error: null,
      };
    }

    const rows = data as unknown as DbProfileRow[];
    const skillsMap = await fetchFreelancerSkillsMap(
      supabase,
      rows.map((r) => r.id)
    );

    const freelancers: PublicFreelancer[] = rows.map((row) => {
      const skills = skillsMap.get(row.id) || [];

      return {
        id: row.id,
        username: row.username,
        fullName: row.full_name,
        avatarUrl: row.avatar_url,
        title: row.title,
        bio: row.bio,
        hourlyRate: row.hourly_rate ? Number(row.hourly_rate) : null,
        rating: row.rating ? Number(row.rating) : 5,
        reviewCount: row.review_count ? Number(row.review_count) : 0,
        totalEarnings: 0,
        earningsTier: row.earnings_tier ?? null,
        skills,
        createdAt: row.created_at,
      };
    });

    return {
      freelancers,
      source: 'supabase',
      error: null,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error loading freelancers';
    return {
      freelancers: [],
      source: 'fallback',
      error: message,
    };
  }
}

export interface GetFreelancerByUsernameResult {
  freelancer: PublicFreelancer | null;
  source: 'supabase' | 'fallback';
  error?: string | null;
}

/**
 * Server Action: Fetches a single public freelancer profile by username.
 * Respects RLS and returns null if not found, not eligible, or suspended.
 */
export async function getFreelancerByUsername(
  username: string
): Promise<GetFreelancerByUsernameResult> {
  try {
    if (!username || !username.trim()) {
      return { freelancer: null, source: 'supabase', error: 'Username is required' };
    }

    const supabase = await createClient();
    const cleanIdentifier = username.trim();
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanIdentifier);

    let query = supabase
      .from('public_profiles')
      .select(`
        id,
        username,
        full_name,
        avatar_url,
        title,
        bio,
        hourly_rate,
        rating,
        review_count,
        earnings_tier,
        created_at
      `);

    if (isUuid) {
      query = query.or(`id.eq.${cleanIdentifier},username.ilike.${cleanIdentifier}`);
    } else {
      query = query.ilike('username', cleanIdentifier);
    }

    const { data, error } = await query.maybeSingle();

    if (!error && data) {
      const skillsMap = await fetchFreelancerSkillsMap(supabase, [data.id]);
      const skills = skillsMap.get(data.id) || [];

      const freelancer: PublicFreelancer = {
        id: data.id,
        username: data.username || data.id,
        fullName: data.full_name || 'Independent Specialist',
        avatarUrl: data.avatar_url,
        title: data.title,
        bio: data.bio,
        hourlyRate: data.hourly_rate ? Number(data.hourly_rate) : null,
        rating: data.rating ? Number(data.rating) : 5,
        reviewCount: data.review_count ? Number(data.review_count) : 0,
        totalEarnings: 0,
        earningsTier: data.earnings_tier ?? null,
        skills,
        createdAt: data.created_at,
      };

      return { freelancer, source: 'supabase', error: null };
    }

    if (!error && !data) {
      // Authoritative database returned no matching active profile: profile does NOT exist
      return { freelancer: null, source: 'supabase', error: null };
    }

    // Only if a database/network error occurred during offline development, allow demo accounts
    if (error) {
      const fallback = INITIAL_FREELANCERS.find(
        (f) =>
          f.username.toLowerCase() === cleanIdentifier.toLowerCase() ||
          f.id.toLowerCase() === cleanIdentifier.toLowerCase()
      );

      if (fallback) {
        const freelancer: PublicFreelancer = {
          id: fallback.id,
          username: fallback.username,
          fullName: fallback.name,
          avatarUrl: fallback.avatarUrl,
          title: fallback.title,
          bio: fallback.bio,
          hourlyRate: fallback.hourlyRate,
          rating: fallback.rating,
          reviewCount: fallback.reviewCount,
          totalEarnings: 15000,
          skills: fallback.skills.map((s, idx) => ({
            id: `fs-${idx}`,
            name: s,
            slug: s.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
          })),
          createdAt: '2025-01-15T00:00:00.000Z',
        };
        return { freelancer, source: 'fallback', error: null };
      }
    }

    return { freelancer: null, source: 'supabase', error: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error loading freelancer';
    return { freelancer: null, source: 'fallback', error: message };
  }
}

