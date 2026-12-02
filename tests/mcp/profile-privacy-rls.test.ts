import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getPublicProfilesMap } from '../../lib/domain/public-profiles';
import { searchJobsWithClient } from '../../lib/domain/jobs';
import { getContractsForUser } from '../../lib/domain/contracts';

test('Profile Privacy RLS (PGlite simulation): restricts public.profiles to owner and exposes safe public_profiles view', async () => {
  const db = new PGlite();

  await db.exec(`
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('request.jwt.claims', true)::jsonb ->> 'sub', '')::uuid;
    $$;

    CREATE ROLE anon NOLOGIN;
    CREATE ROLE authenticated NOLOGIN;

    CREATE TABLE public.profiles (
      id uuid PRIMARY KEY,
      username text NOT NULL,
      full_name text NOT NULL,
      avatar_url text,
      bio text,
      title text,
      hourly_rate numeric(10,2),
      skills_overview text,
      can_hire boolean NOT NULL DEFAULT true,
      can_work boolean NOT NULL DEFAULT true,
      rating numeric(3,2) NOT NULL DEFAULT 5.00,
      review_count integer NOT NULL DEFAULT 0,
      total_earnings numeric(12,2) NOT NULL DEFAULT 0,
      total_spent numeric(12,2) NOT NULL DEFAULT 0,
      is_suspended boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE public.companies (id uuid PRIMARY KEY, name text NOT NULL);
    CREATE TABLE public.company_members (
      company_id uuid REFERENCES public.companies(id),
      user_id uuid REFERENCES public.profiles(id),
      role text NOT NULL,
      PRIMARY KEY (company_id, user_id)
    );
    CREATE TABLE public.jobs (
      id uuid PRIMARY KEY,
      client_id uuid NOT NULL REFERENCES public.profiles(id),
      company_id uuid REFERENCES public.companies(id),
      title text NOT NULL,
      status text NOT NULL
    );
    CREATE TABLE public.proposals (
      id uuid PRIMARY KEY,
      job_id uuid NOT NULL REFERENCES public.jobs(id),
      freelancer_id uuid NOT NULL REFERENCES public.profiles(id),
      status text NOT NULL
    );

    ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.proposals ENABLE ROW LEVEL SECURITY;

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

    CREATE POLICY profiles_select_owner
      ON public.profiles
      FOR SELECT
      TO authenticated
      USING (auth.uid() = id);

    CREATE POLICY proposals_insert_freelancer
      ON public.proposals
      FOR INSERT
      TO authenticated
      WITH CHECK (
        auth.uid() = freelancer_id
        AND public.is_caller_active()
        AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = auth.uid() AND p.can_work = true)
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

    REVOKE SELECT ON public.profiles FROM PUBLIC;
    REVOKE SELECT ON public.profiles FROM anon;
    GRANT SELECT ON public.profiles TO authenticated;
    GRANT SELECT ON public.jobs, public.company_members TO authenticated;
    GRANT SELECT, INSERT ON public.proposals TO authenticated;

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

    REVOKE ALL ON public.public_profiles FROM PUBLIC;
    GRANT USAGE ON SCHEMA public, auth TO anon, authenticated;
    GRANT SELECT ON public.public_profiles TO anon, authenticated;
  `);

  const clientA = '11111111-1111-4111-8111-111111111111';
  const freeActive = '22222222-2222-4222-8222-222222222222';
  const freeSuspended = '33333333-3333-4333-8333-333333333333';
  const jobId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';

  await db.exec(`
    INSERT INTO public.profiles (id, username, full_name, total_earnings, total_spent, is_suspended) VALUES
      ('${clientA}', 'client_a', 'Client A', 0, 12500.00, false),
      ('${freeActive}', 'free_active', 'Active Freelancer', 4800.00, 0, false),
      ('${freeSuspended}', 'free_susp', 'Suspended User', 99000.00, 0, true);

    INSERT INTO public.jobs (id, client_id, company_id, title, status) VALUES
      ('${jobId}', '${clientA}', NULL, 'Public Job', 'published');
  `);

  async function runAs(role: 'anon' | 'authenticated', userId: string | null, sql: string) {
    await db.exec('BEGIN');
    await db.exec(`SET LOCAL ROLE ${role}`);
    if (userId) {
      await db.exec(`SELECT set_config('request.jwt.claims', '{"sub":"${userId}"}', true)`);
    } else {
      await db.exec(`SELECT set_config('request.jwt.claims', '{}', true)`);
    }
    try {
      const res = await db.query(sql);
      await db.exec('COMMIT');
      return res.rows as Array<Record<string, unknown>>;
    } catch (err) {
      await db.exec('ROLLBACK');
      throw err;
    }
  }

  // 1. Anon cannot SELECT from public.profiles
  await assert.rejects(
    () => runAs('anon', null, 'SELECT id, total_spent FROM public.profiles'),
    /permission denied/i
  );

  // 2. Anon CAN SELECT from public.public_profiles (excludes suspended, no raw totals)
  const anonPublic = await runAs(
    'anon',
    null,
    'SELECT id, username, payment_verified, spend_tier, earnings_tier FROM public.public_profiles ORDER BY username'
  );
  assert.equal(anonPublic.length, 2);
  assert.deepEqual(
    anonPublic.map((r) => r.username),
    ['client_a', 'free_active']
  );
  assert.equal(anonPublic[0].payment_verified, true);
  assert.equal(anonPublic[0].spend_tier, '$10k+');
  assert.equal(anonPublic[1].earnings_tier, '$1k+');

  // 3. Unrelated authenticated user gets 0 rows for another user's public.profiles row
  const crossUser = await runAs(
    'authenticated',
    freeActive,
    `SELECT id, total_spent FROM public.profiles WHERE id = '${clientA}'`
  );
  assert.equal(crossUser.length, 0);

  // 4. Profile owner CAN read their own financial aggregates & is_suspended
  const ownerRow = await runAs(
    'authenticated',
    clientA,
    `SELECT id, total_spent, is_suspended FROM public.profiles WHERE id = '${clientA}'`
  );
  assert.equal(ownerRow.length, 1);
  assert.equal(Number(ownerRow[0].total_spent), 12500);
  assert.equal(ownerRow[0].is_suspended, false);

  // 5. Suspended user is blocked from inserting proposals by is_caller_active()
  await assert.rejects(
    () => runAs('anon', null, 'SELECT public.is_caller_active()'),
    /permission denied/i
  );
  const activeCheck = await runAs('authenticated', freeActive, 'SELECT public.is_caller_active() AS active');
  assert.equal(activeCheck[0].active, true);
  const suspCheck = await runAs('authenticated', freeSuspended, 'SELECT public.is_caller_active() AS active');
  assert.equal(suspCheck[0].active, false);

  await assert.rejects(
    () =>
      runAs(
        'authenticated',
        freeSuspended,
        `INSERT INTO public.proposals (id, job_id, freelancer_id, status) VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', '${jobId}', '${freeSuspended}', 'submitted')`
      ),
    /row-level security/i
  );

  // 6. Active freelancer CAN insert proposal on another client's published job
  await runAs(
    'authenticated',
    freeActive,
    `INSERT INTO public.proposals (id, job_id, freelancer_id, status) VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', '${jobId}', '${freeActive}', 'submitted')`
  );

  // 7. Job owner CANNOT self-apply
  await assert.rejects(
    () =>
      runAs(
        'authenticated',
        clientA,
        `INSERT INTO public.proposals (id, job_id, freelancer_id, status) VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3', '${jobId}', '${clientA}', 'submitted')`
      ),
    /row-level security/i
  );

  await db.close();
});

test('Application Refactor: searchJobsWithClient and getContractsForUser read from public_profiles without embedding profiles!', async () => {
  const queriedTables: string[] = [];

  const mockSupabase = {
    from: (table: string) => {
      queriedTables.push(table);
      const builder: Record<string, unknown> = {
        select: (cols?: string) => {
          if (table === 'jobs' || table === 'contracts') {
            assert.equal(
              String(cols || '').includes('profiles!'),
              false,
              `Query on ${table} must not embed profiles! join`
            );
          }
          return builder;
        },
        eq: () => builder,
        in: () => builder,
        or: () => builder,
        gte: () => builder,
        order: () => builder,
        range: () => builder,
        limit: () => builder,
        then: (resolve: (val: unknown) => void) => {
          if (table === 'jobs') {
            resolve({
              data: [
                {
                  id: '11111111-1111-4111-8111-111111111111',
                  client_id: 'client-1',
                  title: 'Test Job',
                  description: 'Desc',
                  project_type: 'fixed',
                  budget_min: 1000,
                  experience_level: 'expert',
                  duration: '1_to_3_months',
                  status: 'published',
                  proposals_count: 1,
                  created_at: new Date().toISOString(),
                },
              ],
              count: 1,
              error: null,
            });
            return;
          }
          if (table === 'contracts') {
            resolve({
              data: [
                {
                  id: '22222222-2222-4222-8222-222222222222',
                  proposal_id: '33333333-3333-4333-8333-333333333333',
                  job_id: '11111111-1111-4111-8111-111111111111',
                  client_id: 'client-1',
                  freelancer_id: 'free-1',
                  contract_type: 'fixed',
                  title: 'Contract 1',
                  allow_manual_time: false,
                  status: 'active',
                  created_at: new Date().toISOString(),
                  updated_at: new Date().toISOString(),
                },
              ],
              count: 1,
              error: null,
            });
            return;
          }
          if (table === 'public_profiles') {
            resolve({
              data: [
                {
                  id: 'client-1',
                  username: 'client_one',
                  full_name: 'Client One',
                  rating: 4.9,
                  review_count: 5,
                  payment_verified: true,
                  spend_tier: '$10k+',
                  earnings_tier: '$0',
                  created_at: '2025-01-01T00:00:00.000Z',
                },
                {
                  id: 'free-1',
                  username: 'free_one',
                  full_name: 'Free One',
                  title: 'TypeScript Architect',
                  rating: 5.0,
                  review_count: 2,
                  payment_verified: false,
                  spend_tier: '$0',
                  earnings_tier: '$1k+',
                  created_at: '2025-02-01T00:00:00.000Z',
                },
              ],
              error: null,
            });
            return;
          }
          resolve({ data: [], count: 0, error: null });
        },
      };
      return builder;
    },
  } as unknown as SupabaseClient;

  const jobsRes = await searchJobsWithClient(mockSupabase, {}, { allowFallback: false });
  assert.equal(jobsRes.jobs.length, 1);
  assert.equal(jobsRes.jobs[0].client.name, 'Client One');
  assert.equal(jobsRes.jobs[0].client.paymentVerified, true);
  assert.equal(jobsRes.jobs[0].client.spendTier, '$10k+');
  assert.equal(jobsRes.jobs[0].client.totalSpent, undefined);

  const contractsRes = await getContractsForUser(mockSupabase, 'free-1', { as: 'freelancer' });
  assert.equal(contractsRes.success, true);
  assert.equal(contractsRes.contracts[0].clientName, 'Client One');
  assert.equal(contractsRes.contracts[0].freelancerName, 'Free One');
  assert.equal(contractsRes.contracts[0].freelancerTitle, 'TypeScript Architect');

  const pubMap = await getPublicProfilesMap(mockSupabase, ['client-1']);
  assert.equal(pubMap.get('client-1')?.spendTier, '$10k+');
  assert.ok(queriedTables.includes('public_profiles'));
});

test('Counterpart Profile Lookup: getPublicProfilesMap deduplicates IDs and handles missing or errored profiles gracefully', async () => {
  let lastInIds: string[] = [];
  const okClient = {
    from: () => ({
      select: () => ({
        in: (_col: string, ids: string[]) => {
          lastInIds = ids;
          return Promise.resolve({
            data: [
              {
                id: 'u-1',
                username: 'alice',
                full_name: 'Alice',
                avatar_url: null,
                title: 'Engineer',
                rating: 5,
                review_count: 3,
                payment_verified: true,
                spend_tier: '$1k+',
                earnings_tier: '$10k+',
                created_at: '2025-01-01T00:00:00.000Z',
              },
            ],
            error: null,
          });
        },
      }),
    }),
  } as unknown as SupabaseClient;

  // Empty / nullish inputs short-circuit without querying
  const emptyMap = await getPublicProfilesMap(okClient, [null, undefined, '']);
  assert.equal(emptyMap.size, 0);

  // Deduplicates IDs and returns undefined for missing/suspended counterpart
  const map = await getPublicProfilesMap(okClient, ['u-1', 'u-1', 'u-suspended', null]);
  assert.deepEqual(lastInIds, ['u-1', 'u-suspended']);
  assert.equal(map.get('u-1')?.fullName, 'Alice');
  assert.equal(map.get('u-suspended'), undefined);

  // Error from public_profiles returns empty Map without throwing
  const errClient = {
    from: () => ({
      select: () => ({
        in: () => Promise.resolve({ data: null, error: { message: 'relation public_profiles does not exist' } }),
      }),
    }),
  } as unknown as SupabaseClient;
  const errMap = await getPublicProfilesMap(errClient, ['u-1']);
  assert.equal(errMap.size, 0);
});
