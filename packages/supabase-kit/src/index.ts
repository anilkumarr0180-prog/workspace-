import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export interface SupabaseConnectionConfig {
  internalUrl: string;
  publicUrl: string;
  publishableKey: string;
}

export interface VerifiedBearerContext {
  userId: string;
  email: string | null;
  accessToken: string;
  supabase: SupabaseClient;
}

export type BearerVerificationResult =
  | { ok: true; context: VerifiedBearerContext }
  | { ok: false; status: 401; error: string };

/**
 * Resolves public and internal Supabase URLs without reading service-role keys.
 */
export function resolveSupabaseConfig(
  env: Record<string, string | undefined> = process.env
): SupabaseConnectionConfig {
  const publicUrl = (env.NEXT_PUBLIC_SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const internalUrl = (env.SUPABASE_INTERNAL_URL || '').trim().replace(/\/+$/, '') || publicUrl;
  const publishableKey = (
    env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    ''
  ).trim();

  if (!internalUrl) {
    throw new Error('Missing SUPABASE_INTERNAL_URL or NEXT_PUBLIC_SUPABASE_URL.');
  }
  if (!publishableKey) {
    throw new Error('Missing NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY or NEXT_PUBLIC_SUPABASE_ANON_KEY.');
  }

  return {
    internalUrl,
    publicUrl: publicUrl || internalUrl,
    publishableKey,
  };
}

/**
 * Creates a public anon/publishable Supabase client (no service-role, RLS enforced).
 */
export function createPublicClient(
  env: Record<string, string | undefined> = process.env
): SupabaseClient {
  const { internalUrl, publishableKey } = resolveSupabaseConfig(env);
  return createClient(internalUrl, publishableKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

/**
 * Creates a strictly user-scoped Supabase client carrying the caller's Bearer JWT.
 * PostgreSQL RLS is always enforced; service-role keys are never used here.
 */
export function createUserScopedClient(
  accessToken: string,
  env: Record<string, string | undefined> = process.env
): SupabaseClient {
  const { internalUrl, publishableKey } = resolveSupabaseConfig(env);
  return createClient(internalUrl, publishableKey, {
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

/**
 * Verifies an Authorization Bearer JWT against Supabase Auth and returns
 * a user-scoped client for RLS-enforced queries.
 */
export async function verifyBearerUser(
  authorizationHeader: string | undefined,
  env: Record<string, string | undefined> = process.env
): Promise<BearerVerificationResult> {
  const match = authorizationHeader?.match(/^Bearer\s+(.+)$/i);
  const accessToken = match?.[1]?.trim();

  if (!accessToken) {
    return { ok: false, status: 401, error: 'Missing or invalid Authorization Bearer token.' };
  }

  const supabase = createUserScopedClient(accessToken, env);
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser(accessToken);

  if (error || !user) {
    return {
      ok: false,
      status: 401,
      error: error?.message || 'Invalid or expired access token.',
    };
  }

  return {
    ok: true,
    context: {
      userId: user.id,
      email: user.email ?? null,
      accessToken,
      supabase,
    },
  };
}
