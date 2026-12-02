-- Migration: 20261201000002_revoke_anon_is_caller_active.sql
-- Description: Explicitly revoke EXECUTE on public.is_caller_active() from anon
--              (overriding Supabase default public schema function privileges)
--              while preserving EXECUTE for authenticated.

REVOKE ALL ON FUNCTION public.is_caller_active() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.is_caller_active() FROM anon;
GRANT EXECUTE ON FUNCTION public.is_caller_active() TO authenticated;
