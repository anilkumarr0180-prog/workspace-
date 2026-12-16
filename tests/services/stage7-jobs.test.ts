import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createJobsHandler } from '../../services/jobs-service/src/server.ts';

const RECRUITER_ID = '11111111-1111-4111-8111-111111111111';
const CANDIDATE_ID = '22222222-2222-4222-8222-222222222222';
const JOB_ID = '33333333-3333-4333-8333-333333333333';
const CAT_ID = '44444444-4444-4444-8444-444444444444';

test('Stage 7: jobs-service covers discovery, CRUD, ownership, saved-jobs, categories, and notifications', async () => {
  let actorId = RECRUITER_ID;
  let jobStatus = 'published';
  let isSaved = false;
  const notifications: Array<Record<string, unknown>> = [];
  const emails: Array<Record<string, unknown>> = [];

  const sampleJobRow = {
    id: JOB_ID,
    client_id: RECRUITER_ID,
    company_id: null,
    category_id: CAT_ID,
    title: 'Senior Node.js Architect',
    description: 'Build reliable microservices with Node.js 24 and Supabase.',
    project_type: 'fixed',
    budget_min: 3000,
    budget_max: 5000,
    experience_level: 'expert',
    duration: '1_to_3_months',
    status: jobStatus,
    proposals_count: 2,
    is_featured: false,
    created_at: '2026-12-10T00:00:00.000Z',
    companies: null,
    categories: { id: CAT_ID, name: 'Development & IT', slug: 'development-it' },
    job_skills: [],
  };

  const makeQueryBuilder = (table: string) => {
    let sawGteCreatedAt = false;
    const chain: Record<string, unknown> = {
      select: () => chain,
      eq: (_col: string, val: unknown) => {
        if (table === 'jobs' && _col === 'status' && val === 'published') {
          return Promise.resolve({ data: [{ category_id: CAT_ID }], error: null });
        }
        return chain;
      },
      in: () => chain,
      not: () => chain,
      or: () => chain,
      gte: (_col: string) => {
        if (table === 'jobs' && _col === 'created_at') sawGteCreatedAt = true;
        return chain;
      },
      ilike: () => chain,
      order: () => chain,
      range: async () => ({
        data: [{ ...sampleJobRow, status: jobStatus }],
        count: 1,
        error: null,
      }),
      limit: () => chain,
      maybeSingle: async () => {
        if (table === 'jobs') {
          if (sawGteCreatedAt) return { data: null, error: null };
          return { data: { ...sampleJobRow, status: jobStatus }, error: null };
        }
        if (table === 'saved_jobs') {
          return { data: isSaved ? { job_id: JOB_ID } : null, error: null };
        }
        if (table === 'profiles') {
          return {
            data: { id: actorId, active_mode: 'client', can_hire: true, full_name: 'Recruiter' },
            error: null,
          };
        }
        if (table === 'categories') {
          return { data: { id: CAT_ID, name: 'Development & IT', slug: 'development-it' }, error: null };
        }
        return { data: null, error: null };
      },
      single: async () => ({ data: { ...sampleJobRow, status: jobStatus }, error: null }),
      insert: () => {
        if (table === 'saved_jobs') {
          isSaved = true;
          return Promise.resolve({ error: null });
        }
        return {
          select: () => ({
            single: async () => ({ data: { ...sampleJobRow, status: 'published' }, error: null }),
            maybeSingle: async () => ({ data: { id: 'skill-1', name: 'Node.js', slug: 'nodejs' }, error: null }),
          }),
          then: (resolve: (v: unknown) => void) => Promise.resolve({ error: null }).then(resolve),
        };
      },
      update: (vals: { status?: string }) => {
        if (vals.status) jobStatus = vals.status;
        return {
          eq: () => ({
            select: () => ({
              single: async () => ({ data: { ...sampleJobRow, status: jobStatus }, error: null }),
            }),
            maybeSingle: async () => ({ data: { ...sampleJobRow, status: jobStatus }, error: null }),
          }),
        };
      },
      delete: () => ({
        eq: () => ({
          eq: async () => {
            isSaved = false;
            return { error: null };
          },
        }),
      }),
      then: (resolve: (v: unknown) => void) => {
        if (table === 'categories') {
          return Promise.resolve({
            data: [
              {
                id: CAT_ID,
                name: 'Development & IT',
                slug: 'development-it',
                icon: 'Code',
                skills: [{ id: 's1', name: 'Node.js', slug: 'nodejs' }],
              },
            ],
            error: null,
          }).then(resolve);
        }
        if (table === 'saved_jobs') {
          return Promise.resolve({
            data: isSaved ? [{ job_id: JOB_ID, created_at: '2026-12-10T00:00:00.000Z', jobs: sampleJobRow }] : [],
            count: isSaved ? 1 : 0,
            error: null,
          }).then(resolve);
        }
        return Promise.resolve({ data: [{ ...sampleJobRow, status: jobStatus }], count: 1, error: null }).then(resolve);
      },
    };
    return chain;
  };

  const mockSupabase = {
    from: (table: string) => makeQueryBuilder(table),
  };

  const handler = createJobsHandler({
    getPublicClient: () => mockSupabase as never,
    verifyBearer: async (authHeader) => {
      if (authHeader !== 'Bearer valid') {
        return { ok: false, status: 401, error: 'Missing or invalid token' };
      }
      return {
        ok: true,
        context: {
          userId: actorId,
          email: 'recruiter@example.com',
          accessToken: 'valid',
          supabase: mockSupabase as never,
        },
      };
    },
    notify: async (payload) => {
      notifications.push(payload);
    },
    queueEmail: async (payload) => {
      emails.push(payload);
    },
  });

  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Health & Ready
    assert.equal((await fetch(`${baseUrl}/health`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/ready`)).status, 200);

    // 2. Categories
    const catRes = await fetch(`${baseUrl}/categories`);
    assert.equal(catRes.status, 200);
    const catJson = (await catRes.json()) as { categories: Array<{ jobCount?: number }> };
    assert.equal(catJson.categories.length, 1);
    assert.equal(catJson.categories[0].jobCount, 1);

    // 3. Public job listing & detail
    const jobsRes = await fetch(`${baseUrl}/jobs?q=Node&page=1&limit=10`);
    assert.equal(jobsRes.status, 200);
    const jobDetail = await fetch(`${baseUrl}/jobs/${JOB_ID}`);
    assert.equal(jobDetail.status, 200);

    // 4. Auth checks on protected routes
    assert.equal((await fetch(`${baseUrl}/jobs/mine`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/saved-jobs`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/jobs`, { method: 'POST', body: '{}' })).status, 401);

    const authHeaders = { Authorization: 'Bearer valid', 'Content-Type': 'application/json' };

    // 5. Create job -> 201 + notification + email
    actorId = RECRUITER_ID;
    const createRes = await fetch(`${baseUrl}/jobs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        title: 'Senior Node.js Architect',
        category: 'Development & IT',
        description: 'Build reliable microservices with Node.js 24 and Supabase for our marketplace.',
        projectType: 'fixed',
        fixedAmount: 4000,
        experienceLevel: 'expert',
        duration: '1_to_3_months',
        skills: ['Node.js'],
      }),
    });
    assert.equal(createRes.status, 201);
    assert.equal(notifications.at(-1)?.type, 'job_created');
    assert.equal(emails.at(-1)?.eventType, 'job_posted');

    // 6. Ownership check on PATCH /jobs/:id -> 403 for non-owner
    actorId = CANDIDATE_ID;
    const forbiddenPatch = await fetch(`${baseUrl}/jobs/${JOB_ID}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ status: 'draft' }),
    });
    assert.equal(forbiddenPatch.status, 403);

    // 7. Recruiter withdraw -> 200
    actorId = RECRUITER_ID;
    const withdrawRes = await fetch(`${baseUrl}/jobs/${JOB_ID}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ action: 'withdraw' }),
    });
    assert.equal(withdrawRes.status, 200);
    assert.equal(jobStatus, 'cancelled');

    // 8. Saved jobs lifecycle (candidate)
    actorId = CANDIDATE_ID;
    const badSave = await fetch(`${baseUrl}/saved-jobs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jobId: 'not-a-uuid' }),
    });
    assert.equal(badSave.status, 404);

    const saveFirst = await fetch(`${baseUrl}/saved-jobs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jobId: JOB_ID }),
    });
    assert.equal(saveFirst.status, 201);

    const saveDup = await fetch(`${baseUrl}/saved-jobs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jobId: JOB_ID }),
    });
    assert.equal(saveDup.status, 200);

    const listSaved = await fetch(`${baseUrl}/saved-jobs`, { headers: authHeaders });
    assert.equal(listSaved.status, 200);
    const savedJson = (await listSaved.json()) as { savedJobIds: string[]; savedJobs: unknown[] };
    assert.deepEqual(savedJson.savedJobIds, [JOB_ID]);
    assert.equal(savedJson.savedJobs.length, 1);

    const delSaved = await fetch(`${baseUrl}/saved-jobs/${JOB_ID}`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(delSaved.status, 200);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});
