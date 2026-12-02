-- Migration: 20261201000001_restrict_profiles_and_public_view.sql
-- Description: Restrict direct SELECT on public.profiles to the authenticated profile owner
--              and expose approved public fields via public.public_profiles without raw
--              financial totals (total_earnings, total_spent) or moderation flags (is_suspended).

-- ============================================================================
-- 1. SCOPED ACTIVE-USER HELPER FOR RLS POLICIES
-- ============================================================================
CREATE OR REPLACE FUNCTION public.is_caller_active()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT COALESCE(
        (SELECT NOT p.is_suspended FROM public.profiles p WHERE p.id = auth.uid()),
        false
    );
$$;

REVOKE ALL ON FUNCTION public.is_caller_active() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_caller_active() TO authenticated;

-- ============================================================================
-- 2. PRESERVE proposals_insert_freelancer WITH ALL EXISTING CHECKS
-- ============================================================================
-- Preserves every condition from 20261027000001_proposals_prevent_self_application_rls.sql:
--   * auth.uid() = freelancer_id
--   * applicant is unsuspended (via public.is_caller_active()) AND p.can_work = true
--   * target job is published, not owned by applicant, and not posted by applicant's company team
DROP POLICY IF EXISTS proposals_insert_freelancer ON public.proposals;

CREATE POLICY proposals_insert_freelancer
    ON public.proposals
    FOR INSERT
    TO authenticated
    WITH CHECK (
        auth.uid() = freelancer_id
        AND public.is_caller_active()
        AND EXISTS (
            SELECT 1 FROM public.profiles p
             WHERE p.id = auth.uid()
               AND p.can_work = true
        )
        AND EXISTS (
            SELECT 1 FROM public.jobs j
             WHERE j.id = proposals.job_id
               AND j.status = 'published'
               AND j.client_id IS DISTINCT FROM auth.uid()
               AND (
                   j.company_id IS NULL
                   OR NOT EXISTS (
                       SELECT 1 FROM public.company_members cm
                        WHERE cm.company_id = j.company_id
                          AND cm.user_id = auth.uid()
                          AND cm.role IN ('owner', 'admin', 'hiring_manager')
                   )
               )
        )
    );

-- ============================================================================
-- 3. RESTRICT public.profiles SELECT TO AUTHENTICATED OWNERS ONLY
-- ============================================================================
REVOKE SELECT ON public.profiles FROM PUBLIC;
REVOKE SELECT ON public.profiles FROM anon;
GRANT SELECT ON public.profiles TO authenticated;

DROP POLICY IF EXISTS profiles_select_public ON public.profiles;
DROP POLICY IF EXISTS profiles_select_owner ON public.profiles;

CREATE POLICY profiles_select_owner
    ON public.profiles
    FOR SELECT
    TO authenticated
    USING (auth.uid() = id);

-- ============================================================================
-- 4. RESTRICTED PUBLIC PROFILE VIEW (public.public_profiles)
-- ============================================================================
-- Security model:
--   * Explicitly sets security_invoker = false so PostgreSQL evaluates the view
--     with the view owner's privileges (postgres), allowing anon and authenticated
--     PostgREST callers to read approved public fields for non-suspended users
--     even though direct SELECT on public.profiles is restricted to auth.uid() = id.
--   * Filters WHERE p.is_suspended = false inside the view definition so suspended
--     accounts are excluded without exposing the is_suspended column.
--   * Excludes raw total_earnings, total_spent, and is_suspended columns; exposes
--     only boolean payment_verified and coarse spend_tier / earnings_tier bands
--     (intentional approximate marketplace trust ranges; does not reveal exact balances).
CREATE OR REPLACE VIEW public.public_profiles
WITH (security_invoker = false)
AS
SELECT
    p.id,
    p.username,
    p.full_name,
    p.avatar_url,
    p.bio,
    p.title,
    p.hourly_rate,
    p.skills_overview,
    p.can_hire,
    p.can_work,
    p.rating,
    p.review_count,
    p.created_at,
    (p.total_spent > 0) AS payment_verified,
    CASE
        WHEN p.total_spent >= 100000 THEN '$100k+'
        WHEN p.total_spent >= 10000  THEN '$10k+'
        WHEN p.total_spent >= 1000   THEN '$1k+'
        WHEN p.total_spent > 0       THEN '<$1k'
        ELSE '$0'
    END AS spend_tier,
    CASE
        WHEN p.total_earnings >= 100000 THEN '$100k+'
        WHEN p.total_earnings >= 10000  THEN '$10k+'
        WHEN p.total_earnings >= 1000   THEN '$1k+'
        WHEN p.total_earnings > 0       THEN '<$1k'
        ELSE '$0'
    END AS earnings_tier
FROM public.profiles p
WHERE p.is_suspended = false;

ALTER VIEW public.public_profiles OWNER TO postgres;

REVOKE ALL ON public.public_profiles FROM PUBLIC;
GRANT SELECT ON public.public_profiles TO anon, authenticated;
