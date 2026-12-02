import type { SupabaseClient } from '@supabase/supabase-js';

export interface PublicProfileSummary {
  id: string;
  username: string;
  fullName: string;
  avatarUrl: string | null;
  bio: string | null;
  title: string | null;
  hourlyRate: number | null;
  rating: number | null;
  reviewCount: number;
  createdAt: string | null;
  paymentVerified: boolean;
  spendTier: string | null;
  earningsTier: string | null;
}

interface RawPublicProfileRow {
  id: string;
  username: string;
  full_name: string;
  avatar_url?: string | null;
  bio?: string | null;
  title?: string | null;
  hourly_rate?: number | null;
  rating?: number | null;
  review_count?: number | null;
  created_at?: string | null;
  payment_verified?: boolean | null;
  spend_tier?: string | null;
  earnings_tier?: string | null;
}

/**
 * Batch-fetch approved public profile summaries from `public.public_profiles`
 * for a list of user IDs. Safe for anon and cross-user authenticated callers.
 */
export async function getPublicProfilesMap(
  supabase: SupabaseClient,
  userIds: Array<string | null | undefined>
): Promise<Map<string, PublicProfileSummary>> {
  const uniqueIds = Array.from(
    new Set(userIds.filter((id): id is string => Boolean(id && id.trim())))
  );

  const map = new Map<string, PublicProfileSummary>();
  if (uniqueIds.length === 0) {
    return map;
  }

  const { data, error } = await supabase
    .from('public_profiles')
    .select(
      'id, username, full_name, avatar_url, bio, title, hourly_rate, rating, review_count, created_at, payment_verified, spend_tier, earnings_tier'
    )
    .in('id', uniqueIds);

  if (error || !Array.isArray(data)) {
    return map;
  }

  for (const row of data as unknown as RawPublicProfileRow[]) {
    if (!row?.id) continue;
    map.set(row.id, {
      id: row.id,
      username: row.username,
      fullName: row.full_name,
      avatarUrl: row.avatar_url ?? null,
      bio: row.bio ?? null,
      title: row.title ?? null,
      hourlyRate:
        row.hourly_rate !== null && row.hourly_rate !== undefined
          ? Number(row.hourly_rate)
          : null,
      rating:
        row.rating !== null && row.rating !== undefined ? Number(row.rating) : null,
      reviewCount: Number(row.review_count) || 0,
      createdAt: row.created_at ?? null,
      paymentVerified: Boolean(row.payment_verified),
      spendTier: row.spend_tier ?? null,
      earningsTier: row.earnings_tier ?? null,
    });
  }

  return map;
}
