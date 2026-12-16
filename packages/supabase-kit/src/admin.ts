import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { resolveSupabaseConfig } from './index.ts';

/**
 * Creates a privileged service-role Supabase client for services that
 * genuinely require admin database access (e.g., email-worker, notifications-service).
 * Never import this module in browser code or unprivileged services.
 */
export function createServiceAdminClient(
  env: Record<string, string | undefined> = process.env
): SupabaseClient {
  if (typeof window !== 'undefined') {
    throw new Error('Security Violation: createServiceAdminClient cannot run in the browser.');
  }

  const { internalUrl } = resolveSupabaseConfig(env);
  const serviceRoleKey = (
    env.SUPABASE_SERVICE_ROLE_KEY ||
    env.SUPABASE_SECRET_KEY ||
    ''
  ).trim();

  if (!serviceRoleKey) {
    throw new Error('Missing SUPABASE_SERVICE_ROLE_KEY for privileged service client.');
  }

  return createClient(internalUrl, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}
