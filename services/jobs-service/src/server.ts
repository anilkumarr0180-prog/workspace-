import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createPublicClient,
  verifyBearerUser,
  type BearerVerificationResult,
} from '../../../packages/supabase-kit/src/index.ts';
import {
  ServiceHttpClient,
  logStructured,
} from '../../../packages/service-client/src/index.ts';
import type { ServiceHealthResponse } from '../../../packages/shared-types/src/index.ts';
import {
  searchJobsWithClient,
  getJobByIdWithClient,
  mapSupabaseJobToFrontend,
  type SupabaseJobRow,
} from '../../../lib/domain/jobs.ts';
import {
  createJobWithClient,
  updateJobWithClient,
  listMyJobsWithClient,
  closeJobWithClient,
} from '../../../lib/domain/job-management.ts';
import type { Job, TaxonomyCategory, TaxonomySkill } from '../../../lib/types.ts';

const SERVICE_NAME = 'jobs-service';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface JobsServerDeps {
  env?: Record<string, string | undefined>;
  getPublicClient?: () => SupabaseClient;
  verifyBearer?: (authHeader: string | undefined) => Promise<BearerVerificationResult>;
  notify?: (payload: {
    userId: string;
    type: string;
    title: string;
    message: string;
    link?: string;
    metadata?: Record<string, unknown>;
    idempotencyKey?: string;
  }) => Promise<void>;
  queueEmail?: (payload: Record<string, unknown>) => Promise<void>;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  headers: Record<string, string> = {}
): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
}

export function createJobsHandler(deps: JobsServerDeps = {}) {
  const env = deps.env || process.env;
  const getPublic = () => (deps.getPublicClient ? deps.getPublicClient() : createPublicClient(env));
  const verifyUser = (auth?: string) =>
    deps.verifyBearer ? deps.verifyBearer(auth) : verifyBearerUser(auth, env);

  const sendNotification = async (payload: {
    userId: string;
    type: string;
    title: string;
    message: string;
    link?: string;
    metadata?: Record<string, unknown>;
    idempotencyKey?: string;
  }) => {
    if (deps.notify) {
      await deps.notify(payload).catch(() => undefined);
      return;
    }
    const notifUrl = env.NOTIFICATIONS_SERVICE_URL?.trim();
    const internalSecret = env.INTERNAL_SERVICE_SECRET?.trim();
    if (!notifUrl || !internalSecret) return;

    const client = new ServiceHttpClient({
      baseUrl: notifUrl,
      timeoutMs: 1500,
      serviceToken: internalSecret,
      serviceName: SERVICE_NAME,
    });
    await client.requestJsonSafe('/internal/notifications', {
      method: 'POST',
      body: payload,
    });
  };

  const dispatchEmail = async (payload: Record<string, unknown>) => {
    if (deps.queueEmail) {
      await deps.queueEmail(payload).catch(() => undefined);
      return;
    }
    try {
      const { queueAndDispatchEmail } = await import('../../../lib/email/queue.ts');
      await queueAndDispatchEmail(payload as never).catch(() => undefined);
    } catch {
      // Best-effort email dispatch
    }
  };

  return async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'GET' && pathname === '/health') {
      const body: ServiceHealthResponse = {
        status: 'ok',
        service: SERVICE_NAME,
        timestamp: new Date().toISOString(),
        uptimeSeconds: Math.floor(process.uptime()),
      };
      sendJson(res, 200, body);
      return;
    }

    if (method === 'GET' && pathname === '/ready') {
      try {
        const supabase = getPublic();
        const { error } = await supabase.from('categories').select('id').limit(1);
        if (error) {
          sendJson(res, 503, { status: 'degraded', service: SERVICE_NAME, error: error.message });
          return;
        }
        sendJson(res, 200, { status: 'ok', service: SERVICE_NAME, ready: true });
      } catch (err: unknown) {
        sendJson(res, 503, {
          status: 'degraded',
          service: SERVICE_NAME,
          error: err instanceof Error ? err.message : 'Readiness check failed',
        });
      }
      return;
    }

    // GET /categories
    if (method === 'GET' && pathname === '/categories') {
      try {
        const supabase = getPublic();
        const [{ data: dbCategories, error: catErr }, { data: dbJobs }] = await Promise.all([
          supabase
            .from('categories')
            .select(`
              id,
              name,
              slug,
              icon,
              skills (
                id,
                name,
                slug
              )
            `)
            .eq('is_active', true)
            .order('display_order', { ascending: true }),
          supabase
            .from('jobs')
            .select('category_id')
            .eq('status', 'published'),
        ]);

        if (catErr) {
          sendJson(res, 200, { categories: [], source: 'supabase', error: catErr.message });
          return;
        }

        if (!dbCategories || dbCategories.length === 0) {
          sendJson(res, 200, { categories: [], source: 'supabase', error: null });
          return;
        }

        const counts = new Map<string, number>();
        for (const row of dbJobs || []) {
          if (row.category_id) {
            counts.set(row.category_id, (counts.get(row.category_id) || 0) + 1);
          }
        }

        const categories: TaxonomyCategory[] = (dbCategories as Array<{
          id: string;
          name: string;
          slug: string;
          icon: string | null;
          skills: TaxonomySkill[] | null;
        }>).map((cat) => {
          const count = counts.get(cat.id);
          return {
            id: cat.id,
            name: cat.name,
            slug: cat.slug,
            icon: cat.icon || 'Briefcase',
            jobCount: count && count > 0 ? count : undefined,
            skills: Array.isArray(cat.skills) ? cat.skills : [],
          };
        });

        sendJson(
          res,
          200,
          { categories, source: 'supabase', error: null },
          { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300' }
        );
      } catch (err: unknown) {
        sendJson(res, 500, {
          categories: [],
          error: err instanceof Error ? err.message : 'Internal Server Error',
          source: 'supabase',
        });
      }
      return;
    }

    // GET /jobs
    if (method === 'GET' && pathname === '/jobs') {
      try {
        const supabase = getPublic();
        const result = await searchJobsWithClient(
          supabase,
          {
            query: url.searchParams.get('q') || undefined,
            category: url.searchParams.get('category') || undefined,
            projectType: url.searchParams.get('projectType') || undefined,
            experienceLevel: url.searchParams.get('experienceLevel') || undefined,
            minBudget: url.searchParams.get('minBudget')
              ? Number(url.searchParams.get('minBudget'))
              : undefined,
            sortBy:
              (url.searchParams.get('sortBy') as 'newest' | 'budget_high' | 'proposals_low') || 'newest',
            page: url.searchParams.get('page') ? Number(url.searchParams.get('page')) : 1,
            limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : 20,
          },
          { allowFallback: true }
        );
        sendJson(res, 200, result);
      } catch (err: unknown) {
        sendJson(res, 500, {
          jobs: [],
          total: 0,
          error: err instanceof Error ? err.message : 'Failed to fetch jobs',
        });
      }
      return;
    }

    // GET /jobs/mine (Recruiter-owned job listing)
    if (method === 'GET' && pathname === '/jobs/mine') {
      const auth = await verifyUser(req.headers.authorization);
      if (!auth.ok) {
        sendJson(res, 401, { success: false, error: auth.error, code: 'UNAUTHENTICATED' });
        return;
      }
      const status = url.searchParams.get('status') || 'all';
      const limit = url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : 20;
      const result = await listMyJobsWithClient(auth.context.supabase, auth.context.userId, {
        status: status as never,
        sortBy: 'newest',
        page: 1,
        limit,
      });
      sendJson(res, result.success ? 200 : 400, result);
      return;
    }

    // POST /jobs (Bearer JWT + RLS)
    if (method === 'POST' && pathname === '/jobs') {
      const auth = await verifyUser(req.headers.authorization);
      if (!auth.ok) {
        sendJson(res, 401, { error: auth.error || 'Authentication required', code: 'UNAUTHENTICATED' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const createPayload: Record<string, unknown> = {
          title: body.title,
          description: body.description,
          projectType: body.projectType,
          experienceLevel: body.experienceLevel,
          duration: body.duration,
          skills: body.skills,
        };
        if (body.category !== undefined) createPayload.category = body.category;
        if (body.budgetMin !== undefined) createPayload.budgetMin = body.budgetMin;
        if (body.budgetMax !== undefined) createPayload.budgetMax = body.budgetMax;
        if (body.fixedAmount !== undefined) createPayload.fixedAmount = body.fixedAmount;
        if (body.companyId !== undefined) createPayload.companyId = body.companyId;
        if (body.status !== undefined) createPayload.status = body.status;

        const result = await createJobWithClient(
          auth.context.supabase,
          auth.context.userId,
          createPayload as never
        );

        if (!result.success || !result.job) {
          sendJson(res, 400, {
            error: result.error || 'Failed to create job',
          });
          return;
        }

        // Best-effort notification & email when published
        await sendNotification({
          userId: auth.context.userId,
          type: 'job_created',
          title: 'Job Successfully Posted',
          message: `Your job listing "${result.job.title}" is now published and open for proposals.`,
          link: `/jobs/${result.job.id}`,
          idempotencyKey: `job_created:${result.job.id}:${auth.context.userId}`,
        });

        if (auth.context.email) {
          const budgetDisplay =
            result.job.projectType === 'hourly'
              ? `$${result.job.budget.hourlyMin || 0} - $${result.job.budget.hourlyMax || 0}/hr`
              : `$${result.job.budget.fixedAmount || 0}`;

          await dispatchEmail({
            eventType: 'job_posted',
            templateKey: 'job_posted_v1',
            recipientEmail: auth.context.email,
            recipientUserId: auth.context.userId,
            subject: `Your job posting "${result.job.title}" is now live on Workspace`,
            payload: {
              clientName: typeof body.clientName === 'string' ? body.clientName : 'Client',
              jobTitle: result.job.title,
              jobId: result.job.id,
              category: result.job.category,
              projectType: result.job.projectType,
              budget: budgetDisplay,
              skills: result.job.skills,
              accountState: 'existing_account',
            },
            relatedEntityId: result.job.id,
            idempotencyKey: `email:job_posted:${result.job.id}:${auth.context.userId}`,
            immediate: true,
          });
        }

        sendJson(res, 201, { success: true, job: result.job });
      } catch (err: unknown) {
        logStructured('error', SERVICE_NAME, 'create_job_error', {
          error: err instanceof Error ? err.message : String(err),
        });
        sendJson(res, 400, {
          error: err instanceof Error ? err.message : 'Invalid request body',
        });
      }
      return;
    }

    // GET /saved-jobs & POST /saved-jobs (Bearer JWT + RLS)
    if (pathname === '/saved-jobs') {
      const auth = await verifyUser(req.headers.authorization);
      if (!auth.ok) {
        sendJson(res, 401, { error: auth.error || 'Authentication required', code: 'UNAUTHENTICATED' });
        return;
      }

      if (method === 'GET') {
        const { data, count, error } = await auth.context.supabase
          .from('saved_jobs')
          .select(
            `
            job_id,
            created_at,
            jobs (
              id,
              client_id,
              company_id,
              category_id,
              title,
              description,
              project_type,
              budget_min,
              budget_max,
              experience_level,
              duration,
              status,
              proposals_count,
              is_featured,
              created_at,
              companies (id, name, location),
              categories (id, name, slug),
              job_skills (skills (id, name, slug))
            )
          `,
            { count: 'exact' }
          )
          .eq('user_id', auth.context.userId)
          .order('created_at', { ascending: false });

        if (error) {
          sendJson(res, 200, { savedJobs: [], savedJobIds: [], total: 0, source: 'fallback' });
          return;
        }

        const savedJobIds: string[] = [];
        const savedJobs: Job[] = [];
        for (const row of (data || []) as Array<{ job_id: string; jobs: unknown }>) {
          if (row.job_id) savedJobIds.push(row.job_id);
          const jobRow = Array.isArray(row.jobs) ? row.jobs[0] : row.jobs;
          if (jobRow && typeof jobRow === 'object') {
            savedJobs.push(mapSupabaseJobToFrontend(jobRow as SupabaseJobRow));
          }
        }

        sendJson(res, 200, {
          savedJobs,
          savedJobIds,
          total: count ?? savedJobs.length,
          source: 'supabase',
        });
        return;
      }

      if (method === 'POST') {
        const body = await readJsonBody(req);
        const rawJobId = body?.jobId;
        if (!rawJobId || typeof rawJobId !== 'string' || !rawJobId.trim()) {
          sendJson(res, 400, { error: 'Valid jobId is required', code: 'INVALID_JOB_ID' });
          return;
        }
        const trimmedId = rawJobId.trim();
        if (!UUID_REGEX.test(trimmedId)) {
          sendJson(res, 404, { error: 'Target job not found (invalid ID format).', code: 'JOB_NOT_FOUND' });
          return;
        }

        const { data: job, error: jobErr } = await auth.context.supabase
          .from('jobs')
          .select('id')
          .eq('id', trimmedId)
          .maybeSingle();

        if (jobErr || !job) {
          sendJson(res, 404, { error: 'Target job not found.', code: 'JOB_NOT_FOUND' });
          return;
        }

        const { data: existing } = await auth.context.supabase
          .from('saved_jobs')
          .select('job_id')
          .eq('user_id', auth.context.userId)
          .eq('job_id', trimmedId)
          .maybeSingle();

        if (existing) {
          sendJson(res, 200, { success: true, saved: true, alreadySaved: true });
          return;
        }

        const { error: insertErr } = await auth.context.supabase
          .from('saved_jobs')
          .insert({ user_id: auth.context.userId, job_id: trimmedId });

        if (insertErr) {
          if (insertErr.code === '23505') {
            sendJson(res, 200, { success: true, saved: true, alreadySaved: true });
            return;
          }
          sendJson(res, 400, { error: insertErr.message, code: insertErr.code });
          return;
        }

        sendJson(res, 201, { success: true, saved: true, alreadySaved: false });
        return;
      }
    }

    // DELETE /saved-jobs/:jobId (Bearer JWT + RLS)
    if (method === 'DELETE' && pathname.startsWith('/saved-jobs/')) {
      const auth = await verifyUser(req.headers.authorization);
      if (!auth.ok) {
        sendJson(res, 401, { error: auth.error || 'Authentication required', code: 'UNAUTHENTICATED' });
        return;
      }
      const jobId = decodeURIComponent(pathname.slice('/saved-jobs/'.length)).trim();
      if (!jobId) {
        sendJson(res, 400, { error: 'Job ID is required', code: 'INVALID_JOB_ID' });
        return;
      }
      if (!UUID_REGEX.test(jobId)) {
        sendJson(res, 404, { error: 'Target job not found.', code: 'JOB_NOT_FOUND' });
        return;
      }

      const { error } = await auth.context.supabase
        .from('saved_jobs')
        .delete()
        .eq('user_id', auth.context.userId)
        .eq('job_id', jobId);

      if (error) {
        sendJson(res, 400, { error: error.message, code: error.code });
        return;
      }
      sendJson(res, 200, { success: true, saved: false });
      return;
    }

    // GET|PATCH|DELETE /jobs/:id
    if (pathname.startsWith('/jobs/')) {
      const jobId = decodeURIComponent(pathname.slice('/jobs/'.length)).trim();
      if (!jobId) {
        sendJson(res, 400, { error: 'Job ID is required' });
        return;
      }

      if (method === 'GET') {
        let client = getPublic();
        let viewerUserId: string | null = null;
        if (req.headers.authorization) {
          const auth = await verifyUser(req.headers.authorization);
          if (auth.ok) {
            client = auth.context.supabase;
            viewerUserId = auth.context.userId;
          }
        }
        const { job, source } = await getJobByIdWithClient(client, jobId, { allowFallback: true });
        if (!job) {
          sendJson(res, 404, { error: 'Job not found' });
          return;
        }

        let viewerContract: { id: string; status: string } | null = null;
        let viewerProposal: { id: string; status: string } | null = null;
        if (viewerUserId && UUID_REGEX.test(jobId)) {
          try {
            const [{ data: contractRow }, { data: proposalRow }] = await Promise.all([
              client
                .from('contracts')
                .select('id, status')
                .eq('job_id', jobId)
                .eq('freelancer_id', viewerUserId)
                .in('status', ['active', 'pending_offer', 'paused', 'completed'])
                .order('created_at', { ascending: false })
                .limit(1)
                .maybeSingle(),
              client
                .from('proposals')
                .select('id, status')
                .eq('job_id', jobId)
                .eq('freelancer_id', viewerUserId)
                .not('status', 'in', '("withdrawn","rejected")')
                .order('created_at', { ascending: false })
                .limit(1)
                .maybeSingle(),
            ]);
            if (contractRow) viewerContract = { id: contractRow.id, status: contractRow.status };
            if (proposalRow) viewerProposal = { id: proposalRow.id, status: proposalRow.status };
          } catch {
            // Non-fatal
          }
        }

        sendJson(res, 200, { job, source, viewerContract, viewerProposal });
        return;
      }

      const auth = await verifyUser(req.headers.authorization);
      if (!auth.ok) {
        sendJson(res, 401, { success: false, error: auth.error, code: 'UNAUTHENTICATED' });
        return;
      }

      if (method === 'PATCH') {
        const body = await readJsonBody(req);

        if (body.action === 'withdraw') {
          const result = await closeJobWithClient(auth.context.supabase, auth.context.userId, {
            jobId,
            targetStatus: 'cancelled',
          });
          const statusCode = result.success
            ? 200
            : result.code === 'FORBIDDEN'
            ? 403
            : result.code === 'NOT_FOUND'
            ? 404
            : 400;
          sendJson(res, statusCode, result);
          return;
        }

        const result = await updateJobWithClient(auth.context.supabase, auth.context.userId, {
          ...body,
          jobId,
        } as never);

        const statusCode = result.success
          ? 200
          : result.code === 'FORBIDDEN'
          ? 403
          : result.code === 'NOT_FOUND'
          ? 404
          : 400;
        sendJson(res, statusCode, result);
        return;
      }

      if (method === 'DELETE') {
        const result = await closeJobWithClient(auth.context.supabase, auth.context.userId, {
          jobId,
          targetStatus: 'cancelled',
        });
        const statusCode = result.success
          ? 200
          : result.code === 'FORBIDDEN'
          ? 403
          : result.code === 'NOT_FOUND'
          ? 404
          : 400;
        sendJson(res, statusCode, result);
        return;
      }
    }

    sendJson(res, 404, { error: 'Not found' });
  };
}
