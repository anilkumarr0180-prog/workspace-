import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';

test('RLS Isolation: User-scoped JWT enforces tenant isolation on jobs, proposals, and contracts', async () => {
  const db = new PGlite();

  await db.exec(`
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('request.jwt.claims', true)::jsonb ->> 'sub', '')::uuid;
    $$;

    CREATE ROLE authenticated NOLOGIN;

    CREATE TABLE public.profiles (
      id uuid PRIMARY KEY,
      username text NOT NULL,
      full_name text NOT NULL,
      active_mode text NOT NULL DEFAULT 'freelancer',
      is_suspended boolean NOT NULL DEFAULT false
    );

    CREATE TABLE public.companies (
      id uuid PRIMARY KEY,
      name text NOT NULL
    );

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

    CREATE TABLE public.contracts (
      id uuid PRIMARY KEY,
      job_id uuid NOT NULL REFERENCES public.jobs(id),
      client_id uuid NOT NULL REFERENCES public.profiles(id),
      company_id uuid REFERENCES public.companies(id),
      freelancer_id uuid NOT NULL REFERENCES public.profiles(id),
      title text NOT NULL,
      status text NOT NULL
    );

    ALTER TABLE public.jobs ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.proposals ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.contracts ENABLE ROW LEVEL SECURITY;

    CREATE POLICY jobs_select_authenticated ON public.jobs FOR SELECT TO authenticated USING (
      status = 'published'
      OR client_id = auth.uid()
      OR company_id IN (SELECT company_id FROM public.company_members WHERE user_id = auth.uid())
    );

    CREATE POLICY proposals_select_involved ON public.proposals FOR SELECT TO authenticated USING (
      freelancer_id = auth.uid()
      OR EXISTS (
        SELECT 1 FROM public.jobs j WHERE j.id = job_id AND j.client_id = auth.uid()
      )
    );

    CREATE POLICY contracts_select_involved ON public.contracts FOR SELECT TO authenticated USING (
      freelancer_id = auth.uid()
      OR client_id = auth.uid()
      OR company_id IN (
        SELECT company_id FROM public.company_members
        WHERE user_id = auth.uid() AND role IN ('owner', 'admin', 'hiring_manager')
      )
    );

    GRANT USAGE ON SCHEMA public, auth TO authenticated;
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO authenticated;
  `);

  const clientA = '11111111-1111-4111-8111-111111111111';
  const clientB = '22222222-2222-4222-8222-222222222222';
  const freelancerA = '33333333-3333-4333-8333-333333333333';
  const freelancerB = '44444444-4444-4444-8444-444444444444';
  const hiringMgr = '55555555-5555-4555-8555-555555555555';
  const compA = '66666666-6666-4666-8666-666666666666';

  await db.exec(`
    INSERT INTO public.profiles (id, username, full_name, active_mode) VALUES
      ('${clientA}', 'client_a', 'Client A', 'client'),
      ('${clientB}', 'client_b', 'Client B', 'client'),
      ('${freelancerA}', 'free_a', 'Freelancer A', 'freelancer'),
      ('${freelancerB}', 'free_b', 'Freelancer B', 'freelancer'),
      ('${hiringMgr}', 'mgr_a', 'Hiring Manager', 'client');

    INSERT INTO public.companies (id, name) VALUES ('${compA}', 'Acme Corp');
    INSERT INTO public.company_members (company_id, user_id, role) VALUES ('${compA}', '${hiringMgr}', 'hiring_manager');

    INSERT INTO public.jobs (id, client_id, company_id, title, status) VALUES
      ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', '${clientA}', '${compA}', 'Published Job A', 'published'),
      ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', '${clientB}', NULL, 'Secret Draft Job B', 'draft');

    INSERT INTO public.proposals (id, job_id, freelancer_id, status) VALUES
      ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', '${freelancerA}', 'submitted'),
      ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', '${freelancerB}', 'submitted');

    INSERT INTO public.contracts (id, job_id, client_id, company_id, freelancer_id, title, status) VALUES
      ('cccccccc-cccc-4ccc-8ccc-ccccccccccc1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', '${clientA}', '${compA}', '${freelancerA}', 'Contract A', 'active'),
      ('cccccccc-cccc-4ccc-8ccc-ccccccccccc2', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', '${clientB}', NULL, '${freelancerB}', 'Contract B', 'active');
  `);

  async function queryAs(userId: string, sql: string) {
    await db.exec('BEGIN');
    await db.exec(`SET LOCAL ROLE authenticated`);
    await db.exec(`SELECT set_config('request.jwt.claims', '{"sub":"${userId}"}', true)`);
    const result = await db.query(sql);
    await db.exec('COMMIT');
    return result.rows as Array<Record<string, unknown>>;
  }

  // 1. Freelancer A sees published job, NOT Client B's draft job
  const jobsAsFreeA = await queryAs(freelancerA, 'SELECT title FROM public.jobs ORDER BY title');
  assert.deepEqual(
    jobsAsFreeA.map((r) => r.title),
    ['Published Job A']
  );

  // 2. Freelancer A sees only their own contract, NOT Freelancer B's contract
  const contractsAsFreeA = await queryAs(freelancerA, 'SELECT title FROM public.contracts');
  assert.deepEqual(
    contractsAsFreeA.map((r) => r.title),
    ['Contract A']
  );

  // 3. Freelancer B cannot see Freelancer A's proposal
  const propsAsFreeB = await queryAs(freelancerB, 'SELECT id FROM public.proposals');
  assert.deepEqual(
    propsAsFreeB.map((r) => r.id),
    ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2']
  );

  // 4. Company hiring_manager sees Acme Corp's Contract A, NOT Client B's Contract B
  const contractsAsMgr = await queryAs(hiringMgr, 'SELECT title FROM public.contracts');
  assert.deepEqual(
    contractsAsMgr.map((r) => r.title),
    ['Contract A']
  );

  await db.close();
});
