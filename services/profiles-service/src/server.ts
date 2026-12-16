import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createPublicClient,
  verifyBearerUser,
  type BearerVerificationResult,
} from '../../../packages/supabase-kit/src/index.ts';
import { logStructured } from '../../../packages/service-client/src/index.ts';
import type { ServiceHealthResponse } from '../../../packages/shared-types/src/index.ts';
import { getEditableProfileWithClient } from '../../../lib/domain/profile.ts';
import { getPublicProfilesMap } from '../../../lib/domain/public-profiles.ts';
import {
  getFreelancersWithClient,
  getFeaturedFreelancersWithClient,
  getFreelancerByUsernameWithClient,
  type FreelancerQueryFilters,
} from '../../../lib/domain/freelancers.ts';

const SERVICE_NAME = 'profiles-service';

export interface ProfilesServerDeps {
  env?: Record<string, string | undefined>;
  getPublicClient?: () => SupabaseClient;
  verifyBearer?: (authHeader: string | undefined) => Promise<BearerVerificationResult>;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, headers: Record<string, string> = {}): void {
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

export function createProfilesHandler(deps: ProfilesServerDeps = {}) {
  const env = deps.env || process.env;
  const getPublic = () => (deps.getPublicClient ? deps.getPublicClient() : createPublicClient(env));
  const verifyUser = (auth?: string) =>
    deps.verifyBearer ? deps.verifyBearer(auth) : verifyBearerUser(auth, env);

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
        const { error } = await supabase.from('public_profiles').select('id').limit(1);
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

    // GET /profiles/public?ids=uuid1,uuid2
    if (method === 'GET' && pathname === '/profiles/public') {
      const ids = (url.searchParams.get('ids') || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 100);
      try {
        const supabase = getPublic();
        const map = await getPublicProfilesMap(supabase, ids);
        sendJson(res, 200, { success: true, profiles: Object.fromEntries(map) });
      } catch (err: unknown) {
        sendJson(res, 500, {
          success: false,
          error: err instanceof Error ? err.message : 'Failed to fetch public profiles',
        });
      }
      return;
    }

    // GET /profiles/me (Bearer JWT + RLS)
    if (method === 'GET' && pathname === '/profiles/me') {
      const auth = await verifyUser(req.headers.authorization);
      if (!auth.ok) {
        sendJson(res, 401, { success: false, error: auth.error });
        return;
      }
      const result = await getEditableProfileWithClient(auth.context.supabase, auth.context.userId);
      sendJson(res, result.error ? 404 : 200, result);
      return;
    }

    // PATCH /profiles/me (Bearer JWT + RLS)
    if (method === 'PATCH' && pathname === '/profiles/me') {
      const auth = await verifyUser(req.headers.authorization);
      if (!auth.ok) {
        sendJson(res, 401, { success: false, error: auth.error });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const allowedFields = [
          'full_name',
          'username',
          'title',
          'bio',
          'hourly_rate',
          'location',
          'availability_status',
          'skills',
          'avatar_url',
        ] as const;
        const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };
        for (const key of allowedFields) {
          if (key in body) updates[key] = body[key];
        }
        const { data, error } = await auth.context.supabase
          .from('profiles')
          .update(updates)
          .eq('id', auth.context.userId)
          .select('id')
          .single();
        if (error) {
          sendJson(res, 400, { success: false, error: error.message });
          return;
        }
        sendJson(res, 200, { success: true, id: data?.id });
      } catch (err: unknown) {
        sendJson(res, 400, {
          success: false,
          error: err instanceof Error ? err.message : 'Invalid profile update payload',
        });
      }
      return;
    }

    // GET /freelancers & GET /freelancers?featured=true
    if (method === 'GET' && pathname === '/freelancers') {
      try {
        const supabase = getPublic();
        const featured = url.searchParams.get('featured') === 'true';
        const limitParam = url.searchParams.get('limit');
        const limit = limitParam ? Math.min(Math.max(Number(limitParam) || 3, 1), 50) : undefined;

        if (featured) {
          const result = await getFeaturedFreelancersWithClient(supabase, limit || 3);
          sendJson(res, 200, result, {
            'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
          });
          return;
        }

        const filters: FreelancerQueryFilters = {
          query: url.searchParams.get('q') || undefined,
          category: url.searchParams.get('category') || undefined,
          badge: url.searchParams.get('badge') || undefined,
          minRate: url.searchParams.get('minRate') ? Number(url.searchParams.get('minRate')) : undefined,
          maxRate: url.searchParams.get('maxRate') ? Number(url.searchParams.get('maxRate')) : undefined,
          availability: url.searchParams.get('availability') || undefined,
          sortBy: (url.searchParams.get('sortBy') as FreelancerQueryFilters['sortBy']) || 'rating',
          limit: limit || 20,
          page: url.searchParams.get('page') ? Number(url.searchParams.get('page')) : 1,
        };

        const result = await getFreelancersWithClient(supabase, filters);
        sendJson(res, 200, result, {
          'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
        });
      } catch (err: unknown) {
        sendJson(res, 500, {
          freelancers: [],
          error: err instanceof Error ? err.message : 'Internal Server Error',
          source: 'supabase',
        });
      }
      return;
    }

    // GET /freelancers/:username
    if (method === 'GET' && pathname.startsWith('/freelancers/')) {
      const username = decodeURIComponent(pathname.slice('/freelancers/'.length)).trim();
      if (!username) {
        sendJson(res, 400, { error: 'Username is required' });
        return;
      }
      try {
        const supabase = getPublic();
        const { freelancer, error } = await getFreelancerByUsernameWithClient(supabase, username);
        if (error) {
          sendJson(res, 500, { error });
          return;
        }
        if (!freelancer) {
          sendJson(res, 404, { error: 'Freelancer not found' });
          return;
        }
        sendJson(res, 200, { freelancer, source: 'supabase' }, {
          'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
        });
      } catch (err: unknown) {
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : 'Internal Server Error',
        });
      }
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  };
}
