import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  CloseJobParamsSchema,
  CreateJobParamsSchema,
  ListMyJobsParamsSchema,
  UpdateJobParamsSchema,
  closeJobWithClient,
  createJobWithClient,
  listMyJobsWithClient,
  updateJobWithClient,
} from '../../lib/domain/job-management.ts';
import {
  computeCanonicalPayloadHash,
  createSignedConfirmationToken,
  verifyAndConsumeConfirmationToken,
  InMemoryConsumedTokenStore,
} from '../../lib/domain/confirmation.ts';
import { createWebMcpHandler } from '../../lib/mcp/web-handler.ts';
import type { McpServerConfig } from '../../services/mcp-server/src/config.ts';

interface StoredJob {
  id: string;
  client_id: string;
  company_id: string | null;
  category_id: string | null;
  title: string;
  description: string;
  project_type: 'fixed' | 'hourly';
  budget_min: number | null;
  budget_max: number | null;
  experience_level: 'entry' | 'intermediate' | 'expert';
  duration:
    | 'less_than_1_month'
    | '1_to_3_months'
    | '3_to_6_months'
    | 'more_than_6_months';
  status: 'draft' | 'published' | 'in_progress' | 'completed' | 'cancelled';
  proposals_count: number;
  is_featured: boolean;
  created_at: string;
  updated_at: string;
}

function makeInMemoryJobSupabase(options: {
  userId: string;
  canHire: boolean;
  isSuspended?: boolean;
  initialJobs?: StoredJob[];
}) {
  const jobs: StoredJob[] = [...(options.initialJobs ?? [])];
  const skills: Array<{ id: string; name: string; slug: string }> = [
    { id: '11111111-1111-4111-8111-111111111111', name: 'TypeScript', slug: 'typescript' },
  ];
  const jobSkills: Array<{ job_id: string; skill_id: string }> = [];
  const categories = [
    { id: '22222222-2222-4222-8222-222222222222', name: 'Web Development', slug: 'web-development' },
  ];
  let idCounter = 1;

  const client = {
    auth: {
      getUser: async () => ({
        data: { user: { id: options.userId, email: `${options.userId}@example.com` } },
        error: null,
      }),
    },
    from: (table: string) => {
      if (table === 'mcp_grant_revocations') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: null, error: null }),
              }),
            }),
          }),
        };
      }

      if (table === 'proposals') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                then: (resolve: (v: unknown) => void) =>
                  resolve({ count: 0, error: null }),
              }),
              then: (resolve: (v: unknown) => void) =>
                resolve({ count: 0, error: null }),
            }),
          }),
        };
      }

      if (table === 'profiles') {
        return {
          select: () => ({
            eq: (_col: string, val: string) => ({
              maybeSingle: async () => ({
                data:
                  val === options.userId
                    ? {
                        id: options.userId,
                        username: options.userId,
                        full_name: `User ${options.userId}`,
                        avatar_url: null,
                        active_mode: options.canHire ? 'client' : 'freelancer',
                        can_hire: options.canHire,
                        can_work: true,
                        is_suspended: Boolean(options.isSuspended),
                      }
                    : null,
                error: null,
              }),
            }),
          }),
        };
      }

      if (table === 'public_profiles') {
        return {
          select: () => ({
            in: async (_col: string, ids: string[]) => ({
              data: ids.map((id) => ({
                id,
                full_name: `User ${id}`,
                avatar_url: null,
                rating: 5,
                review_count: 1,
                total_spent: 0,
                created_at: new Date().toISOString(),
              })),
              error: null,
            }),
          }),
        };
      }

      if (table === 'company_members') {
        return {
          select: () => ({
            eq: () => ({
              in: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
              eq: () => ({
                in: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
              }),
              then: (resolve: (v: unknown) => void) => resolve({ data: [], error: null }),
            }),
          }),
        };
      }

      if (table === 'categories') {
        return {
          select: () => ({
            ilike: () => ({
              limit: () => ({
                maybeSingle: async () => ({ data: categories[0], error: null }),
              }),
            }),
            eq: () => ({
              limit: () => ({
                maybeSingle: async () => ({ data: categories[0], error: null }),
              }),
            }),
            limit: () => ({
              maybeSingle: async () => ({ data: categories[0], error: null }),
            }),
          }),
        };
      }

      if (table === 'skills') {
        return {
          select: () => ({
            eq: (_col: string, slug: string) => ({
              maybeSingle: async () => ({
                data: skills.find((s) => s.slug === slug) ?? null,
                error: null,
              }),
            }),
          }),
          insert: (row: { name: string; slug: string }) => {
            const created = {
              id: `33333333-3333-4333-8333-00000000000${idCounter++}`,
              ...row,
            };
            skills.push(created);
            return {
              select: () => ({
                maybeSingle: async () => ({ data: created, error: null }),
              }),
            };
          },
        };
      }

      if (table === 'job_skills') {
        return {
          delete: () => ({
            eq: async (_col: string, jobId: string) => {
              for (let i = jobSkills.length - 1; i >= 0; i--) {
                if (jobSkills[i].job_id === jobId) jobSkills.splice(i, 1);
              }
              return { error: null };
            },
          }),
          insert: async (row: { job_id: string; skill_id: string }) => {
            jobSkills.push(row);
            return { error: null };
          },
        };
      }

      if (table === 'jobs') {
        return {
          select: (_cols?: string, opts?: { count?: string }) => {
            const filters: Array<(j: StoredJob) => boolean> = [];
            let orderCol = 'created_at';
            let ascending = false;
            let rangeFrom = 0;
            let rangeTo = 100;

            const executeList = () => {
              const matched = jobs
                .filter((j) => filters.every((fn) => fn(j)))
                .sort((a, b) => {
                  const av = (a as unknown as Record<string, unknown>)[orderCol] ?? '';
                  const bv = (b as unknown as Record<string, unknown>)[orderCol] ?? '';
                  if (av === bv) return 0;
                  return ascending ? (av > bv ? 1 : -1) : av < bv ? 1 : -1;
                });
              const sliced = matched.slice(rangeFrom, rangeTo + 1).map((j) => ({
                ...j,
                categories: categories[0],
                companies: null,
                job_skills: jobSkills
                  .filter((js) => js.job_id === j.id)
                  .map((js) => ({
                    skills: skills.find((s) => s.id === js.skill_id) ?? null,
                  })),
              }));
              return {
                data: sliced,
                error: null,
                count: opts?.count === 'exact' ? matched.length : undefined,
              };
            };

            const builder: Record<string, unknown> = {
              eq: (col: string, val: unknown) => {
                filters.push(
                  (j) => (j as unknown as Record<string, unknown>)[col] === val
                );
                return builder;
              },
              gte: (col: string, val: string) => {
                filters.push(
                  (j) =>
                    String((j as unknown as Record<string, unknown>)[col] ?? '') >=
                    val
                );
                return builder;
              },
              order: (col: string, o?: { ascending?: boolean }) => {
                orderCol = col;
                ascending = Boolean(o?.ascending);
                return builder;
              },
              range: (from: number, to: number) => {
                rangeFrom = from;
                rangeTo = to;
                return builder;
              },
              limit: () => builder,
              single: async () => {
                const res = executeList();
                return res.data[0]
                  ? { data: res.data[0], error: null }
                  : { data: null, error: { message: 'Not found' } };
              },
              maybeSingle: async () => {
                const res = executeList();
                return { data: res.data[0] ?? null, error: null };
              },
              then: (resolve: (v: unknown) => void) => resolve(executeList()),
            };
            return builder;
          },
          insert: (payload: Partial<StoredJob>) => {
            const now = new Date().toISOString();
            const created: StoredJob = {
              id: `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${idCounter++}`,
              client_id: payload.client_id!,
              company_id: payload.company_id ?? null,
              category_id: payload.category_id ?? categories[0].id,
              title: payload.title!,
              description: payload.description!,
              project_type: payload.project_type!,
              budget_min: payload.budget_min ?? null,
              budget_max: payload.budget_max ?? null,
              experience_level: payload.experience_level!,
              duration: payload.duration!,
              status: payload.status ?? 'draft',
              proposals_count: 0,
              is_featured: false,
              created_at: now,
              updated_at: now,
            };
            jobs.push(created);
            return {
              select: () => ({
                single: async () => ({ data: created, error: null }),
              }),
            };
          },
          update: (patch: Partial<StoredJob>) => ({
            eq: async (_col: string, id: string) => {
              const target = jobs.find((j) => j.id === id);
              if (target) {
                Object.assign(target, patch, {
                  updated_at: new Date().toISOString(),
                });
              }
              return { error: null };
            },
          }),
        };
      }

      throw new Error(`Unexpected table: ${table}`);
    },
  };

  return { client: client as unknown as SupabaseClient, jobs };
}

const VALID_PUBLISH_INPUT = {
  title: 'Build Next.js MCP Integration',
  description:
    'We need a senior Next.js and Supabase engineer to build and verify our Workspace MCP integration.',
  category: 'Web Development',
  skills: ['TypeScript', 'Next.js'],
  experienceLevel: 'expert' as const,
  projectType: 'fixed' as const,
  fixedAmount: 2500,
  duration: '1_to_3_months' as const,
  status: 'published' as const,
};

test('create_job: draft creation, duplicate protection, invalid budget, and permission checks', async () => {
  // Missing required fields / invalid budget rejected by Zod & validator
  const missingFields = CreateJobParamsSchema.safeParse({ title: 'Short' });
  assert.equal(missingFields.success, false);

  const { client: nonHiringClient } = makeInMemoryJobSupabase({
    userId: 'freelancer-1',
    canHire: false,
  });
  const forbiddenRes = await createJobWithClient(
    nonHiringClient,
    'freelancer-1',
    { ...VALID_PUBLISH_INPUT, status: 'draft' }
  );
  assert.equal(forbiddenRes.success, false);
  assert.equal(forbiddenRes.code, 'FORBIDDEN');

  const { client: clientSupabase } = makeInMemoryJobSupabase({
    userId: 'client-1',
    canHire: true,
  });

  // Invalid fixed budget
  const badBudget = await createJobWithClient(clientSupabase, 'client-1', {
    ...VALID_PUBLISH_INPUT,
    fixedAmount: 0,
  });
  assert.equal(badBudget.success, false);
  assert.equal(badBudget.code, 'VALIDATION_ERROR');

  // Valid draft creation
  const draftRes = await createJobWithClient(clientSupabase, 'client-1', {
    ...VALID_PUBLISH_INPUT,
    status: 'draft',
  });
  assert.equal(draftRes.success, true);
  assert.equal(draftRes.status, 'draft');

  // Duplicate submission within 60s rejected
  const dupRes = await createJobWithClient(clientSupabase, 'client-1', {
    ...VALID_PUBLISH_INPUT,
    status: 'draft',
  });
  assert.equal(dupRes.success, false);
  assert.equal(dupRes.code, 'DUPLICATE_SUBMISSION');
});

test('confirmation tokens: bound to userId, clientId, toolName, payloadHash, and single-use', () => {
  const store = new InMemoryConsumedTokenStore();
  const payloadHash = computeCanonicalPayloadHash(VALID_PUBLISH_INPUT);
  const { token } = createSignedConfirmationToken(
    {
      userId: 'client-1',
      oauthClientId: 'claude-client',
      toolName: 'create_job',
      payloadHash,
    },
    'test-secret'
  );

  // Wrong user rejected
  const wrongUser = verifyAndConsumeConfirmationToken(
    token,
    {
      userId: 'client-2',
      oauthClientId: 'claude-client',
      toolName: 'create_job',
      payloadHash,
    },
    { secret: 'test-secret', consumedStore: store }
  );
  assert.equal(wrongUser.valid, false);

  // Tampered payload rejected
  const tampered = verifyAndConsumeConfirmationToken(
    token,
    {
      userId: 'client-1',
      oauthClientId: 'claude-client',
      toolName: 'create_job',
      payloadHash: computeCanonicalPayloadHash({
        ...VALID_PUBLISH_INPUT,
        fixedAmount: 9999,
      }),
    },
    { secret: 'test-secret', consumedStore: store }
  );
  assert.equal(tampered.valid, false);

  // Valid first consume succeeds
  const ok = verifyAndConsumeConfirmationToken(
    token,
    {
      userId: 'client-1',
      oauthClientId: 'claude-client',
      toolName: 'create_job',
      payloadHash,
    },
    { secret: 'test-secret', consumedStore: store }
  );
  assert.equal(ok.valid, true);

  // Replay rejected
  const replay = verifyAndConsumeConfirmationToken(
    token,
    {
      userId: 'client-1',
      oauthClientId: 'claude-client',
      toolName: 'create_job',
      payloadHash,
    },
    { secret: 'test-secret', consumedStore: store }
  );
  assert.equal(replay.valid, false);
});

test('update_job: ownership, strict protected fields, closed job restriction, and valid update', async () => {
  const otherJobId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
  const myJobId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
  const closedJobId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3';

  // Protected field rejected by strict schema
  const protectedField = UpdateJobParamsSchema.safeParse({
    jobId: myJobId,
    client_id: 'attacker',
  });
  assert.equal(protectedField.success, false);

  const { client } = makeInMemoryJobSupabase({
    userId: 'client-1',
    canHire: true,
    initialJobs: [
      {
        id: otherJobId,
        client_id: 'client-2',
        company_id: null,
        category_id: '22222222-2222-4222-8222-222222222222',
        title: 'Client 2 Private Job',
        description: 'A long enough description for Client 2 job posting in tests.',
        project_type: 'fixed',
        budget_min: 1000,
        budget_max: null,
        experience_level: 'intermediate',
        duration: '1_to_3_months',
        status: 'published',
        proposals_count: 0,
        is_featured: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      {
        id: myJobId,
        client_id: 'client-1',
        company_id: null,
        category_id: '22222222-2222-4222-8222-222222222222',
        title: 'Client 1 Editable Job',
        description: 'A long enough description for Client 1 editable job posting.',
        project_type: 'fixed',
        budget_min: 1500,
        budget_max: null,
        experience_level: 'intermediate',
        duration: '1_to_3_months',
        status: 'published',
        proposals_count: 0,
        is_featured: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      {
        id: closedJobId,
        client_id: 'client-1',
        company_id: null,
        category_id: '22222222-2222-4222-8222-222222222222',
        title: 'Client 1 Closed Job',
        description: 'A long enough description for Client 1 closed job posting.',
        project_type: 'fixed',
        budget_min: 1500,
        budget_max: null,
        experience_level: 'intermediate',
        duration: '1_to_3_months',
        status: 'cancelled',
        proposals_count: 0,
        is_featured: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ],
  });

  // Cannot update another user's job
  const otherRes = await updateJobWithClient(client, 'client-1', {
    jobId: otherJobId,
    title: 'Hijacked Job Title',
  });
  assert.equal(otherRes.success, false);
  assert.equal(otherRes.code, 'FORBIDDEN');

  // Cannot update closed job
  const closedRes = await updateJobWithClient(client, 'client-1', {
    jobId: closedJobId,
    title: 'Reopened Job Title',
  });
  assert.equal(closedRes.success, false);
  assert.equal(closedRes.code, 'INVALID_STATUS');

  // Valid update succeeds
  const okRes = await updateJobWithClient(client, 'client-1', {
    jobId: myJobId,
    title: 'Client 1 Updated Job Title',
    fixedAmount: 2200,
  });
  assert.equal(okRes.success, true);
  assert.equal(okRes.job?.title, 'Client 1 Updated Job Title');
});

test('list_my_jobs: returns only owner jobs, supports status filter, pagination, and empty result', async () => {
  const { client } = makeInMemoryJobSupabase({
    userId: 'client-1',
    canHire: true,
    initialJobs: [
      {
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        client_id: 'client-1',
        company_id: null,
        category_id: '22222222-2222-4222-8222-222222222222',
        title: 'Published Job One',
        description: 'Published job description exceeding fifty characters easily here.',
        project_type: 'fixed',
        budget_min: 500,
        budget_max: null,
        experience_level: 'entry',
        duration: 'less_than_1_month',
        status: 'published',
        proposals_count: 0,
        is_featured: false,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
      },
      {
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
        client_id: 'client-1',
        company_id: null,
        category_id: '22222222-2222-4222-8222-222222222222',
        title: 'Draft Job Two',
        description: 'Draft job description exceeding fifty characters easily here.',
        project_type: 'hourly',
        budget_min: 30,
        budget_max: 60,
        experience_level: 'intermediate',
        duration: '1_to_3_months',
        status: 'draft',
        proposals_count: 0,
        is_featured: false,
        created_at: '2026-12-02T00:00:00Z',
        updated_at: '2026-12-02T00:00:00Z',
      },
      {
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3',
        client_id: 'client-2',
        company_id: null,
        category_id: '22222222-2222-4222-8222-222222222222',
        title: 'Other User Secret Draft',
        description: 'Other user draft job description exceeding fifty characters.',
        project_type: 'fixed',
        budget_min: 900,
        budget_max: null,
        experience_level: 'expert',
        duration: '3_to_6_months',
        status: 'draft',
        proposals_count: 0,
        is_featured: false,
        created_at: '2026-12-03T00:00:00Z',
        updated_at: '2026-12-03T00:00:00Z',
      },
    ],
  });

  const allMine = await listMyJobsWithClient(
    client,
    'client-1',
    ListMyJobsParamsSchema.parse({ page: 1, limit: 1 })
  );
  assert.equal(allMine.success, true);
  assert.equal(allMine.total, 2);
  assert.equal(allMine.jobs.length, 1);

  const draftsOnly = await listMyJobsWithClient(
    client,
    'client-1',
    ListMyJobsParamsSchema.parse({ status: 'draft' })
  );
  assert.equal(draftsOnly.success, true);
  assert.equal(draftsOnly.total, 1);
  assert.equal(draftsOnly.jobs[0]?.title, 'Draft Job Two');

  const emptyCompleted = await listMyJobsWithClient(
    client,
    'client-1',
    ListMyJobsParamsSchema.parse({ status: 'completed' })
  );
  assert.equal(emptyCompleted.success, true);
  assert.equal(emptyCompleted.total, 0);
  assert.equal(emptyCompleted.jobs.length, 0);
});

test('close_job: enforces ownership, valid transitions, already-closed, and nonexistent job', async () => {
  const myJobId = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
  const otherJobId = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2';
  const missingJobId = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd9';

  const { client } = makeInMemoryJobSupabase({
    userId: 'client-1',
    canHire: true,
    initialJobs: [
      {
        id: myJobId,
        client_id: 'client-1',
        company_id: null,
        category_id: '22222222-2222-4222-8222-222222222222',
        title: 'Closable Job',
        description: 'Closable job description exceeding fifty characters easily.',
        project_type: 'fixed',
        budget_min: 1000,
        budget_max: null,
        experience_level: 'intermediate',
        duration: '1_to_3_months',
        status: 'published',
        proposals_count: 0,
        is_featured: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      {
        id: otherJobId,
        client_id: 'client-2',
        company_id: null,
        category_id: '22222222-2222-4222-8222-222222222222',
        title: 'Other User Job',
        description: 'Other user job description exceeding fifty characters easily.',
        project_type: 'fixed',
        budget_min: 1000,
        budget_max: null,
        experience_level: 'intermediate',
        duration: '1_to_3_months',
        status: 'published',
        proposals_count: 0,
        is_featured: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ],
  });

  // Invalid target status rejected by Zod
  assert.equal(
    CloseJobParamsSchema.safeParse({ jobId: myJobId, targetStatus: 'draft' }).success,
    false
  );

  // Nonexistent job
  const missingRes = await closeJobWithClient(client, 'client-1', {
    jobId: missingJobId,
    targetStatus: 'cancelled',
  });
  assert.equal(missingRes.success, false);
  assert.equal(missingRes.code, 'NOT_FOUND');

  // Another user's job
  const forbiddenRes = await closeJobWithClient(client, 'client-1', {
    jobId: otherJobId,
    targetStatus: 'cancelled',
  });
  assert.equal(forbiddenRes.success, false);
  assert.equal(forbiddenRes.code, 'FORBIDDEN');

  // Successful close
  const closedRes = await closeJobWithClient(client, 'client-1', {
    jobId: myJobId,
    targetStatus: 'cancelled',
  });
  assert.equal(closedRes.success, true);
  assert.equal(closedRes.status, 'cancelled');

  // Closing an already closed job rejected
  const alreadyClosed = await closeJobWithClient(client, 'client-1', {
    jobId: myJobId,
    targetStatus: 'completed',
  });
  assert.equal(alreadyClosed.success, false);
  assert.equal(alreadyClosed.code, 'ALREADY_CLOSED');
});

test('Web MCP Handler: Claude two-step create_job publish -> list_my_jobs -> update_job -> close_job', async () => {
  const { client } = makeInMemoryJobSupabase({
    userId: 'client-1',
    canHire: true,
  });

  const cfg: McpServerConfig = {
    nodeEnv: 'test',
    port: 0,
    publicUrl: 'https://workspace.example.com',
    supabaseUrl: 'https://example.supabase.co',
    supabasePublishableKey: 'sb_publishable_test',
    allowedHosts: ['workspace.example.com'],
    allowedOrigins: ['claude.ai', 'claude.com'],
    expectedIssuer: 'https://example.supabase.co/auth/v1',
    trustProxy: false,
    rateLimit: {
      windowMs: 60_000,
      unauthIpLimit: 100,
      userLimit: 100,
      oauthClientLimit: 100,
    },
  };

  const handler = createWebMcpHandler({
    config: cfg,
    supabaseFactory: {
      createUserScopedClient: () => client,
    },
  });

  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      sub: 'client-1',
      client_id: 'claude-client-id',
      iss: cfg.expectedIssuer,
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
  ).toString('base64url');
  const token = `${header}.${payload}.sig`;

  const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
    const res = await handler(
      new Request('https://workspace.example.com/mcp', {
        method: 'POST',
        headers: {
          host: 'workspace.example.com',
          origin: 'https://claude.ai',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      })
    );
    assert.equal(res.status, 200);
    const bodyText = await res.text();
    const dataLine = bodyText
      .split(/\r?\n/)
      .find((line) => line.startsWith('data:'));
    const json = dataLine
      ? JSON.parse(dataLine.slice(5).trim())
      : JSON.parse(bodyText);
    return json.result;
  };

  // Step 1: Preview create_job (published)
  const previewRes = await callTool(1, 'create_job', VALID_PUBLISH_INPUT);
  assert.equal(previewRes.structuredContent.confirmationRequired, true);
  const createToken = previewRes.structuredContent.confirmationToken as string;
  assert.ok(createToken);

  // Step 2: Confirm & publish create_job
  const publishRes = await callTool(2, 'create_job', {
    ...VALID_PUBLISH_INPUT,
    confirmationToken: createToken,
  });
  assert.equal(publishRes.structuredContent.created, true);
  assert.equal(publishRes.structuredContent.status, 'published');
  const createdJobId = publishRes.structuredContent.jobId as string;

  // Step 3: list_my_jobs returns the created job
  const listRes = await callTool(3, 'list_my_jobs', { status: 'published' });
  assert.equal(listRes.structuredContent.total, 1);
  assert.equal(listRes.structuredContent.jobs[0].id, createdJobId);

  // Step 4: update_job two-step
  const updatePreview = await callTool(4, 'update_job', {
    jobId: createdJobId,
    title: 'Updated Next.js MCP Integration',
  });
  assert.equal(updatePreview.structuredContent.confirmationRequired, true);
  const updateDone = await callTool(5, 'update_job', {
    jobId: createdJobId,
    title: 'Updated Next.js MCP Integration',
    confirmationToken: updatePreview.structuredContent.confirmationToken,
  });
  assert.equal(updateDone.structuredContent.updated, true);
  assert.equal(
    updateDone.structuredContent.job.title,
    'Updated Next.js MCP Integration'
  );

  // Step 5: close_job two-step
  const closePreview = await callTool(6, 'close_job', {
    jobId: createdJobId,
    targetStatus: 'cancelled',
  });
  assert.equal(closePreview.structuredContent.confirmationRequired, true);
  const closeDone = await callTool(7, 'close_job', {
    jobId: createdJobId,
    targetStatus: 'cancelled',
    confirmationToken: closePreview.structuredContent.confirmationToken,
  });
  assert.equal(closeDone.structuredContent.closed, true);
  assert.equal(closeDone.structuredContent.status, 'cancelled');
});

test('createJobWithClient: omitted status defaults to published while preserving explicit draft and published', async () => {
  const { client, jobs } = makeInMemoryJobSupabase({
    userId: 'client-status-default',
    canHire: true,
  });

  const baseInput = {
    description:
      'Build a reliable TypeScript and Next.js service with clean validation and database integration.',
    category: 'Web Development',
    skills: ['TypeScript'],
    experienceLevel: 'expert' as const,
    projectType: 'fixed' as const,
    fixedAmount: 3500,
    duration: '1_to_3_months' as const,
  };

  // 1. Omitted status defaults to 'published'
  const omittedRes = await createJobWithClient(client, 'client-status-default', {
    ...baseInput,
    title: 'Omitted Status Defaults To Published',
  } as Parameters<typeof createJobWithClient>[2]);
  assert.equal(omittedRes.success, true);
  assert.equal(omittedRes.status, 'published');
  assert.equal(jobs.find((j) => j.id === omittedRes.job?.id)?.status, 'published');

  // 2. Explicit 'draft' remains 'draft'
  const draftRes = await createJobWithClient(client, 'client-status-default', {
    ...baseInput,
    title: 'Explicit Draft Remains Draft',
    status: 'draft',
  });
  assert.equal(draftRes.success, true);
  assert.equal(draftRes.status, 'draft');
  assert.equal(jobs.find((j) => j.id === draftRes.job?.id)?.status, 'draft');

  // 3. Explicit 'published' remains 'published'
  const publishedRes = await createJobWithClient(client, 'client-status-default', {
    ...baseInput,
    title: 'Explicit Published Remains Published',
    status: 'published',
  });
  assert.equal(publishedRes.success, true);
  assert.equal(publishedRes.status, 'published');
  assert.equal(jobs.find((j) => j.id === publishedRes.job?.id)?.status, 'published');
});
