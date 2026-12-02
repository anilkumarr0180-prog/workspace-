import type { SupabaseClient } from '@supabase/supabase-js';

export interface EditableProfileData {
  id: string;
  username: string;
  fullName: string;
  avatarUrl: string | null;
  title: string | null;
  bio: string | null;
  hourlyRate: number | null;
  skillsOverview: string | null;
  activeMode: 'freelancer' | 'client';
  canHire: boolean;
  canWork: boolean;
  skills: Array<{ id: string; name: string; slug: string }>;
  company?: {
    id: string;
    name: string;
    slug: string;
    website: string | null;
    location: string | null;
    description: string | null;
    logoUrl: string | null;
    role: string;
  } | null;
}

export interface GetEditableProfileResult {
  success: boolean;
  profile?: EditableProfileData;
  availableSkills?: Array<{ id: string; name: string; slug: string }>;
  error?: string;
}

/**
 * Fetch editable profile details for the authenticated user, including skills
 * taxonomy and company links, using a user-scoped Supabase client.
 */
export async function getEditableProfileWithClient(
  supabase: SupabaseClient,
  userId: string
): Promise<GetEditableProfileResult> {
  if (!userId) {
    return { success: false, error: 'Authentication required.' };
  }

  try {
    const { data: profileRow, error: profileError } = await supabase
      .from('profiles')
      .select(`
        id,
        username,
        full_name,
        avatar_url,
        title,
        bio,
        hourly_rate,
        skills_overview,
        active_mode,
        can_hire,
        can_work,
        freelancer_skills (
          skills (
            id,
            name,
            slug
          )
        )
      `)
      .eq('id', userId)
      .maybeSingle();

    if (profileError || !profileRow) {
      return {
        success: false,
        error: profileError?.message || 'Profile record not found.',
      };
    }

    const { data: taxonomySkills } = await supabase
      .from('skills')
      .select('id, name, slug')
      .order('name', { ascending: true })
      .limit(200);

    const { data: companyMember } = await supabase
      .from('company_members')
      .select(`
        role,
        companies (
          id,
          name,
          slug,
          website,
          location,
          description,
          logo_url
        )
      `)
      .eq('user_id', userId)
      .limit(1)
      .maybeSingle();

    let companyData: EditableProfileData['company'] = null;
    if (companyMember && companyMember.companies) {
      const comp = Array.isArray(companyMember.companies)
        ? companyMember.companies[0]
        : companyMember.companies;
      if (comp) {
        companyData = {
          id: comp.id,
          name: comp.name,
          slug: comp.slug,
          website: comp.website,
          location: comp.location,
          description: comp.description,
          logoUrl: comp.logo_url,
          role: companyMember.role,
        };
      }
    }

    type SkillJoinType = { skills: { id: string; name: string; slug: string } | null };
    const userSkills = Array.isArray(profileRow.freelancer_skills)
      ? (profileRow.freelancer_skills as unknown as SkillJoinType[])
          .map((fs) => fs.skills)
          .filter((s): s is { id: string; name: string; slug: string } =>
            Boolean(s && s.id && s.name)
          )
      : [];

    return {
      success: true,
      profile: {
        id: profileRow.id,
        username: profileRow.username,
        fullName: profileRow.full_name,
        avatarUrl: profileRow.avatar_url,
        title: profileRow.title,
        bio: profileRow.bio,
        hourlyRate: profileRow.hourly_rate ? Number(profileRow.hourly_rate) : null,
        skillsOverview: profileRow.skills_overview,
        activeMode: profileRow.active_mode as 'freelancer' | 'client',
        canHire: profileRow.can_hire,
        canWork: profileRow.can_work,
        skills: userSkills,
        company: companyData,
      },
      availableSkills: taxonomySkills || [],
    };
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : 'Failed to retrieve profile.';
    return { success: false, error: message };
  }
}
