import type { SupabaseClient } from '@supabase/supabase-js';

export interface AccountCompanyMembership {
  id: string;
  name: string;
  role: string;
}

export interface WorkspaceAccount {
  id: string;
  email: string | null;
  username: string;
  fullName: string;
  avatarUrl: string | null;
  activeMode: 'freelancer' | 'client';
  canHire: boolean;
  canWork: boolean;
  isSuspended: boolean;
  companies: AccountCompanyMembership[];
}

export interface GetMyAccountResult {
  success: boolean;
  account?: WorkspaceAccount;
  error?: string;
  code?: 'UNAUTHENTICATED' | 'NOT_FOUND' | 'DATABASE_ERROR';
}

interface CompanyMembershipRow {
  role: string;
  companies:
    | { id: string; name: string }
    | Array<{ id: string; name: string }>
    | null;
}

/**
 * Fetch the authenticated user's Workspace account summary, capabilities,
 * and company memberships using a user-scoped Supabase client (RLS enforced).
 */
export async function getMyAccountWithClient(
  supabase: SupabaseClient,
  user: { id: string; email?: string | null }
): Promise<GetMyAccountResult> {
  if (!user?.id) {
    return {
      success: false,
      error: 'Authentication required.',
      code: 'UNAUTHENTICATED',
    };
  }

  const [profileRes, membershipsRes] = await Promise.all([
    supabase
      .from('profiles')
      .select(
        'id, username, full_name, avatar_url, active_mode, can_hire, can_work, is_suspended'
      )
      .eq('id', user.id)
      .maybeSingle(),
    supabase
      .from('company_members')
      .select('role, companies (id, name)')
      .eq('user_id', user.id),
  ]);

  if (profileRes.error) {
    return {
      success: false,
      error: profileRes.error.message,
      code: 'DATABASE_ERROR',
    };
  }

  if (!profileRes.data) {
    return {
      success: false,
      error: 'Profile record not found.',
      code: 'NOT_FOUND',
    };
  }

  const companies: AccountCompanyMembership[] = [];
  if (!membershipsRes.error && Array.isArray(membershipsRes.data)) {
    for (const row of membershipsRes.data as unknown as CompanyMembershipRow[]) {
      const comp = Array.isArray(row.companies) ? row.companies[0] : row.companies;
      if (comp?.id && comp?.name) {
        companies.push({
          id: comp.id,
          name: comp.name,
          role: row.role,
        });
      }
    }
  }

  const p = profileRes.data;
  return {
    success: true,
    account: {
      id: p.id,
      email: user.email ?? null,
      username: p.username,
      fullName: p.full_name,
      avatarUrl: p.avatar_url ?? null,
      activeMode: p.active_mode === 'client' ? 'client' : 'freelancer',
      canHire: Boolean(p.can_hire),
      canWork: Boolean(p.can_work),
      isSuspended: Boolean(p.is_suspended),
      companies,
    },
  };
}
