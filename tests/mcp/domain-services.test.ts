import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getMyAccountWithClient } from '../../lib/domain/account';
import { getEditableProfileWithClient } from '../../lib/domain/profile';
import { searchJobsWithClient, getJobByIdWithClient } from '../../lib/domain/jobs';
import { getContractsForUser } from '../../lib/domain/contracts';

function createMockSupabase(handlers: {
  onQuery: (table: string, filters: Array<{ op: string; col: string; val: unknown }>) => {
    data: unknown;
    count?: number | null;
    error: { message: string; code?: string } | null;
  };
}): SupabaseClient {
  const makeBuilder = (table: string) => {
    const filters: Array<{ op: string; col: string; val: unknown }> = [];
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (col: string, val: unknown) => {
        filters.push({ op: 'eq', col, val });
        return builder;
      },
      in: (col: string, val: unknown) => {
        filters.push({ op: 'in', col, val });
        return builder;
      },
      or: (expr: string) => {
        filters.push({ op: 'or', col: '_or', val: expr });
        return builder;
      },
      gte: (col: string, val: unknown) => {
        filters.push({ op: 'gte', col, val });
        return builder;
      },
      order: () => builder,
      limit: () => builder,
      range: () => builder,
      maybeSingle: async () => handlers.onQuery(table, filters),
      then: (resolve: (val: unknown) => void, reject: (err: unknown) => void) => {
        Promise.resolve(handlers.onQuery(table, filters)).then(resolve, reject);
      },
    };
    return builder;
  };

  return {
    from: (table: string) => makeBuilder(table),
  } as unknown as SupabaseClient;
}

test('Domain Services: getMyAccountWithClient enforces auth and scopes to user.id', async () => {
  const unauthClient = createMockSupabase({
    onQuery: () => ({ data: null, error: null }),
  });
  const unauthRes = await getMyAccountWithClient(unauthClient, { id: '' });
  assert.equal(unauthRes.success, false);
  assert.equal(unauthRes.code, 'UNAUTHENTICATED');

  const queriedUserIds: unknown[] = [];
  const authClient = createMockSupabase({
    onQuery: (table, filters) => {
      const idFilter = filters.find((f) => f.op === 'eq' && (f.col === 'id' || f.col === 'user_id'));
      if (idFilter) queriedUserIds.push(idFilter.val);
      if (table === 'profiles') {
        return {
          data: {
            id: 'user-1',
            username: 'alice_dev',
            full_name: 'Alice Dev',
            avatar_url: null,
            active_mode: 'freelancer',
            can_hire: true,
            can_work: true,
            is_suspended: false,
          },
          error: null,
        };
      }
      return {
        data: [{ role: 'owner', companies: { id: 'comp-1', name: 'Acme' } }],
        error: null,
      };
    },
  });

  const res = await getMyAccountWithClient(authClient, {
    id: 'user-1',
    email: 'alice@example.com',
  });
  assert.equal(res.success, true);
  assert.equal(res.account?.id, 'user-1');
  assert.equal(res.account?.email, 'alice@example.com');
  assert.equal(res.account?.companies.length, 1);
  assert.deepEqual(queriedUserIds, ['user-1', 'user-1']);
});

test('Domain Services: searchJobsWithClient and getJobByIdWithClient never return mock fallback when allowFallback=false', async () => {
  const failingClient = createMockSupabase({
    onQuery: () => ({ data: null, error: { message: 'connection refused' } }),
  });

  const mcpSearchRes = await searchJobsWithClient(failingClient, {}, { allowFallback: false });
  assert.equal(mcpSearchRes.source, 'supabase');
  assert.equal(mcpSearchRes.jobs.length, 0);
  assert.equal(mcpSearchRes.error, 'connection refused');

  // Preserve Next.js fallback when allowFallback=true
  const webSearchRes = await searchJobsWithClient(failingClient, {}, { allowFallback: true });
  assert.equal(webSearchRes.source, 'fallback');
  assert.ok(webSearchRes.jobs.length > 0);

  const invalidIdRes = await getJobByIdWithClient(failingClient, 'not-a-uuid', {
    allowFallback: false,
  });
  assert.equal(invalidIdRes.job, null);
  assert.equal(invalidIdRes.error, 'Invalid job ID format.');
});

test('Domain Services: getEditableProfileWithClient rejects missing userId and maps skills', async () => {
  const client = createMockSupabase({
    onQuery: (table) => {
      if (table === 'profiles') {
        return {
          data: {
            id: 'user-1',
            username: 'alice_dev',
            full_name: 'Alice Dev',
            avatar_url: null,
            title: 'Full-Stack Engineer',
            bio: 'Builds TypeScript apps',
            hourly_rate: 85,
            skills_overview: null,
            active_mode: 'freelancer',
            can_hire: true,
            can_work: true,
            freelancer_skills: [{ skills: { id: 's1', name: 'TypeScript', slug: 'typescript' } }],
          },
          error: null,
        };
      }
      if (table === 'skills') {
        return { data: [{ id: 's1', name: 'TypeScript', slug: 'typescript' }], error: null };
      }
      return { data: null, error: null };
    },
  });

  const unauth = await getEditableProfileWithClient(client, '');
  assert.equal(unauth.success, false);

  const ok = await getEditableProfileWithClient(client, 'user-1');
  assert.equal(ok.success, true);
  assert.equal(ok.profile?.hourlyRate, 85);
  assert.deepEqual(ok.profile?.skills, [{ id: 's1', name: 'TypeScript', slug: 'typescript' }]);
});

test('Domain Services: getContractsForUser scopes by role perspective and rejects empty userId', async () => {
  const capturedFilters: Array<{ table: string; filters: Array<{ op: string; col: string; val: unknown }> }> = [];
  const client = createMockSupabase({
    onQuery: (table, filters) => {
      capturedFilters.push({ table, filters });
      if (table === 'company_members') {
        return { data: [{ company_id: 'comp-1' }], error: null };
      }
      return { data: [], count: 0, error: null };
    },
  });

  const unauth = await getContractsForUser(client, '');
  assert.equal(unauth.success, false);
  assert.equal(unauth.code, 'UNAUTHENTICATED');

  await getContractsForUser(client, 'freelancer-1', { as: 'freelancer' });
  const freelancerQuery = capturedFilters.find((q) => q.table === 'contracts');
  assert.ok(
    freelancerQuery?.filters.some((f) => f.op === 'eq' && f.col === 'freelancer_id' && f.val === 'freelancer-1')
  );

  capturedFilters.length = 0;
  await getContractsForUser(client, 'client-1', { as: 'client' });
  const clientQuery = capturedFilters.find((q) => q.table === 'contracts');
  assert.ok(
    clientQuery?.filters.some(
      (f) => f.op === 'or' && String(f.val).includes('client_id.eq.client-1') && String(f.val).includes('comp-1')
    )
  );
});
