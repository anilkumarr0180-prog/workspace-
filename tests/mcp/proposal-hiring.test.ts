import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  submitProposalWithClient,
  listProposalsWithClient,
  getProposalByIdWithClient,
  getJobApplicantsWithClient,
  withdrawProposalWithClient,
  shortlistProposalWithClient,
  updateProposalStageWithClient,
  declineProposalWithClient,
  saveProposalNotesWithClient,
} from '../../lib/domain/proposal-management.ts';
import {
  createContractOfferWithClient,
  acceptContractOfferWithClient,
  declineContractOfferWithClient,
} from '../../lib/domain/hiring-management.ts';
import { createWebMcpHandler } from '../../lib/mcp/web-handler.ts';
import type { McpServerConfig } from '../../services/mcp-server/src/config.ts';

interface StoredJob {
  id: string;
  client_id: string;
  company_id: string | null;
  title: string;
  status: string;
}

interface StoredProposal {
  id: string;
  job_id: string;
  freelancer_id: string;
  bid_amount: number;
  rate_type: 'fixed' | 'hourly';
  delivery_days: number | null;
  cover_letter: string;
  status: 'submitted' | 'under_review' | 'interviewing' | 'accepted' | 'rejected' | 'withdrawn';
  is_shortlisted: boolean;
  shortlisted_at: string | null;
  declined_reason: string | null;
  client_notes: string | null;
  created_at: string;
  updated_at: string;
}

interface StoredContract {
  id: string;
  proposal_id: string;
  job_id: string;
  client_id: string;
  company_id: string | null;
  freelancer_id: string;
  contract_type: 'fixed' | 'hourly';
  title: string;
  hourly_rate: number | null;
  fixed_price: number | null;
  weekly_hour_limit: number | null;
  allow_manual_time: boolean;
  status: 'pending_offer' | 'active' | 'declined' | 'paused' | 'completed' | 'cancelled';
  offer_message: string | null;
  offer_expires_at: string | null;
  offer_accepted_at: string | null;
  offer_declined_at: string | null;
  declined_reason: string | null;
  created_at: string;
  updated_at: string;
}

class InMemoryMarketplaceDb {
  jobs: StoredJob[] = [];
  proposals: StoredProposal[] = [];
  contracts: StoredContract[] = [];
  companyMembers: Array<{ company_id: string; user_id: string; role: string }> = [];
  profiles: Array<{
    id: string;
    username: string;
    full_name: string;
    can_work: boolean;
    can_hire: boolean;
    is_suspended: boolean;
  }> = [];
  private seq = 1;

  nextUuid(prefix: string) {
    const hex = String(this.seq++).padStart(12, '0');
    return `${prefix}-0000-4000-8000-${hex}`;
  }

  asUser(userId: string): SupabaseClient {

    const makeQuery = (table: string) => {
      const filters: Array<{ op: 'eq' | 'in' | 'not_in'; col: string; val: unknown }> = [];
      let orExpr: string | null = null;
      let rangeSlice: [number, number] | null = null;
      let orderCol: string | null = null;
      let orderAsc = true;
      let pendingInsert: Record<string, unknown> | null = null;
      let pendingUpdate: Record<string, unknown> | null = null;

      const applyFilters = <T extends Record<string, unknown>>(rows: T[]): T[] => {
        let out = [...rows];
        for (const f of filters) {
          if (f.op === 'eq') {
            out = out.filter((r) => r[f.col] === f.val);
          } else if (f.op === 'in') {
            const set = new Set(f.val as unknown[]);
            out = out.filter((r) => set.has(r[f.col]));
          } else if (f.op === 'not_in') {
            const set = new Set(f.val as unknown[]);
            out = out.filter((r) => !set.has(r[f.col]));
          }
        }
        if (orExpr && table === 'jobs') {
          const clientMatch = orExpr.match(/client_id\.eq\.([^,]+)/);
          const cid = clientMatch?.[1];
          out = out.filter((r) => r.client_id === cid);
        }
        if (orderCol) {
          out.sort((a, b) => {
            const av = String(a[orderCol!] ?? '');
            const bv = String(b[orderCol!] ?? '');
            return orderAsc ? av.localeCompare(bv) : bv.localeCompare(av);
          });
        }
        return out;
      };

      const execute = async () => {
        const now = new Date().toISOString();

        if (pendingInsert) {
          if (table === 'proposals') {
            const row: StoredProposal = {
              id: this.nextUuid('bbbbbbbb'),
              job_id: String(pendingInsert.job_id),
              freelancer_id: String(pendingInsert.freelancer_id),
              bid_amount: Number(pendingInsert.bid_amount),
              rate_type: pendingInsert.rate_type as 'fixed' | 'hourly',
              delivery_days:
                pendingInsert.delivery_days !== null &&
                pendingInsert.delivery_days !== undefined
                  ? Number(pendingInsert.delivery_days)
                  : null,
              cover_letter: String(pendingInsert.cover_letter),
              status: 'submitted',
              is_shortlisted: false,
              shortlisted_at: null,
              declined_reason: null,
              client_notes: null,
              created_at: now,
              updated_at: now,
            };
            this.proposals.push(row);
            return { data: [row], error: null, count: 1 };
          }
        }

        if (pendingUpdate) {
          if (table === 'proposals') {
            const matched = applyFilters(
              this.proposals as unknown as Record<string, unknown>[]
            ) as unknown as StoredProposal[];
            for (const p of matched) {
              Object.assign(p, pendingUpdate, { updated_at: now });
            }
            return { data: matched, error: null, count: matched.length };
          }
        }

        let source: Record<string, unknown>[] = [];
        if (table === 'jobs') {
          source = this.jobs as unknown as Record<string, unknown>[];
        } else if (table === 'proposals') {
          // Simulate RLS proposals_select_involved
          source = this.proposals.filter((p) => {
            if (p.freelancer_id === userId) return true;
            const job = this.jobs.find((j) => j.id === p.job_id);
            return job?.client_id === userId;
          }) as unknown as Record<string, unknown>[];
        } else if (table === 'contracts') {
          source = this.contracts.filter(
            (c) => c.freelancer_id === userId || c.client_id === userId
          ) as unknown as Record<string, unknown>[];
        } else if (table === 'profiles') {
          source = this.profiles.filter((p) => p.id === userId) as unknown as Record<
            string,
            unknown
          >[];
        } else if (table === 'public_profiles') {
          source = this.profiles.map((p) => ({
            id: p.id,
            username: p.username,
            full_name: p.full_name,
            avatar_url: null,
            bio: null,
            title: 'Senior Engineer',
            hourly_rate: 95,
            rating: 4.9,
            review_count: 12,
            created_at: now,
            payment_verified: true,
            spend_tier: null,
            earnings_tier: null,
          }));
        } else if (table === 'company_members') {
          source = this.companyMembers as unknown as Record<string, unknown>[];
        } else if (table === 'mcp_grant_revocations') {
          source = [];
        }

        const filtered = applyFilters(source);
        const total = filtered.length;
        const sliced = rangeSlice
          ? filtered.slice(rangeSlice[0], rangeSlice[1] + 1)
          : filtered;

        return { data: sliced, error: null, count: total };
      };

      const builder: Record<string, unknown> = {
        select: () => builder,
        insert: (payload: Record<string, unknown>) => {
          pendingInsert = payload;
          return builder;
        },
        update: (payload: Record<string, unknown>) => {
          pendingUpdate = payload;
          return builder;
        },
        eq: (col: string, val: unknown) => {
          filters.push({ op: 'eq', col, val });
          return builder;
        },
        in: (col: string, val: unknown[]) => {
          filters.push({ op: 'in', col, val });
          return builder;
        },
        not: (col: string, op: string, val: string) => {
          if (op === 'in') {
            const parsed = val
              .replace(/^\(|\)$/g, '')
              .split(',')
              .map((s) => s.replace(/^"|"$/g, '').trim());
            filters.push({ op: 'not_in', col, val: parsed });
          }
          return builder;
        },
        or: (expr: string) => {
          orExpr = expr;
          return builder;
        },
        order: (col: string, opts?: { ascending?: boolean }) => {
          orderCol = col;
          orderAsc = opts?.ascending ?? true;
          return builder;
        },
        range: (from: number, to: number) => {
          rangeSlice = [from, to];
          return builder;
        },
        maybeSingle: async () => {
          const res = await execute();
          return { data: res.data[0] ?? null, error: res.error };
        },
        single: async () => {
          const res = await execute();
          return { data: res.data[0] ?? null, error: res.error };
        },
        then: (resolve: (val: unknown) => void) => {
          execute().then(resolve);
        },
      };

      return builder;
    };

    return {
      auth: {
        getUser: async () => ({
          data: { user: { id: userId, email: `${userId}@example.com` } },
          error: null,
        }),
      },
      from: (table: string) => makeQuery(table),
      rpc: async (fn: string, args: Record<string, unknown>) => {
        const now = new Date().toISOString();
        if (fn === 'toggle_proposal_shortlist') {
          const p = this.proposals.find((x) => x.id === args.p_proposal_id);
          if (!p) return { data: null, error: { message: 'Proposal not found', code: 'P0002' } };
          const job = this.jobs.find((j) => j.id === p.job_id);
          if (job?.client_id !== userId) {
            return { data: null, error: { message: 'Unauthorized', code: '42501' } };
          }
          p.is_shortlisted = Boolean(args.p_shortlist);
          p.shortlisted_at = p.is_shortlisted ? now : null;
          p.updated_at = now;
          return { data: { success: true }, error: null };
        }

        if (fn === 'decline_proposal') {
          const p = this.proposals.find((x) => x.id === args.p_proposal_id);
          if (!p) return { data: null, error: { message: 'Proposal not found', code: 'P0002' } };
          const job = this.jobs.find((j) => j.id === p.job_id);
          if (job?.client_id !== userId) {
            return { data: null, error: { message: 'Unauthorized', code: '42501' } };
          }
          p.status = 'rejected';
          p.declined_reason = (args.p_reason as string | null) ?? null;
          p.updated_at = now;
          return { data: { success: true }, error: null };
        }

        if (fn === 'set_proposal_notes') {
          const p = this.proposals.find((x) => x.id === args.p_proposal_id);
          if (!p) return { data: null, error: { message: 'Proposal not found', code: 'P0002' } };
          const job = this.jobs.find((j) => j.id === p.job_id);
          if (job?.client_id !== userId) {
            return { data: null, error: { message: 'Unauthorized', code: '42501' } };
          }
          p.client_notes = String(args.p_notes ?? '');
          p.updated_at = now;
          return { data: { success: true }, error: null };
        }

        if (fn === 'create_contract_offer') {
          const p = this.proposals.find((x) => x.id === args.p_proposal_id);
          if (!p) return { data: null, error: { message: 'Proposal not found', code: '23503' } };
          const job = this.jobs.find((j) => j.id === p.job_id);
          if (!job || job.client_id !== userId) {
            return { data: null, error: { message: 'Unauthorized', code: '42501' } };
          }
          const contractId = this.nextUuid('cccccccc');
          this.contracts.push({
            id: contractId,
            proposal_id: p.id,
            job_id: job.id,
            client_id: job.client_id,
            company_id: job.company_id,
            freelancer_id: p.freelancer_id,
            contract_type: args.p_contract_type as 'fixed' | 'hourly',
            title: (args.p_title as string | null) || job.title,
            hourly_rate: (args.p_hourly_rate as number | null) ?? null,
            fixed_price: (args.p_fixed_price as number | null) ?? null,
            weekly_hour_limit: (args.p_weekly_hour_limit as number | null) ?? null,
            allow_manual_time: Boolean(args.p_allow_manual_time ?? true),
            status: 'pending_offer',
            offer_message: (args.p_offer_message as string | null) ?? null,
            offer_expires_at: now,
            offer_accepted_at: null,
            offer_declined_at: null,
            declined_reason: null,
            created_at: now,
            updated_at: now,
          });
          if (p.status === 'submitted' || p.status === 'under_review') {
            p.status = 'interviewing';
            p.updated_at = now;
          }
          return { data: contractId, error: null };
        }

        if (fn === 'accept_contract_offer') {
          const c = this.contracts.find((x) => x.id === args.p_contract_id);
          if (!c) return { data: null, error: { message: 'Contract not found', code: '23503' } };
          if (c.freelancer_id !== userId) {
            return { data: null, error: { message: 'Unauthorized', code: '42501' } };
          }
          if (c.status !== 'pending_offer') {
            return { data: null, error: { message: 'Invalid state', code: '22023' } };
          }
          c.status = 'active';
          c.offer_accepted_at = now;
          c.updated_at = now;
          const p = this.proposals.find((x) => x.id === c.proposal_id);
          if (p) {
            p.status = 'accepted';
            p.updated_at = now;
          }
          return { data: true, error: null };
        }

        if (fn === 'decline_contract_offer') {
          const c = this.contracts.find((x) => x.id === args.p_contract_id);
          if (!c) return { data: null, error: { message: 'Contract not found', code: '23503' } };
          if (c.freelancer_id !== userId) {
            return { data: null, error: { message: 'Unauthorized', code: '42501' } };
          }
          if (c.status !== 'pending_offer') {
            return { data: null, error: { message: 'Invalid state', code: '22023' } };
          }
          c.status = 'declined';
          c.declined_reason = (args.p_reason as string | null) ?? null;
          c.offer_declined_at = now;
          c.updated_at = now;
          return { data: true, error: null };
        }

        return { data: null, error: { message: `Unknown RPC: ${fn}` } };
      },
    } as unknown as SupabaseClient;
  }
}

function seedDb() {
  const db = new InMemoryMarketplaceDb();
  const clientId = '11111111-1111-4111-8111-111111111111';
  const freelancerId = '22222222-2222-4222-8222-222222222222';
  const jobId = '33333333-3333-4333-8333-333333333333';
  const draftJobId = '44444444-4444-4444-8444-444444444444';

  db.profiles.push(
    {
      id: clientId,
      username: 'acme_client',
      full_name: 'Acme Client',
      can_work: false,
      can_hire: true,
      is_suspended: false,
    },
    {
      id: freelancerId,
      username: 'dev_freelancer',
      full_name: 'Dev Freelancer',
      can_work: true,
      can_hire: false,
      is_suspended: false,
    }
  );

  db.jobs.push(
    {
      id: jobId,
      client_id: clientId,
      company_id: null,
      title: 'Build Next.js MCP Integration',
      status: 'published',
    },
    {
      id: draftJobId,
      client_id: clientId,
      company_id: null,
      title: 'Draft Unlisted Job',
      status: 'draft',
    }
  );

  return { db, clientId, freelancerId, jobId, draftJobId };
}

test('Proposal domain: submit, duplicate guard, self-apply block, shortlist, stage, notes, and role privacy', async () => {
  const { db, clientId, freelancerId, jobId, draftJobId } = seedDb();
  const clientSb = db.asUser(clientId);
  const freelancerSb = db.asUser(freelancerId);

  // Client cannot apply to own job
  const selfApply = await submitProposalWithClient(clientSb, clientId, {
    jobId,
    bidAmount: 2000,
    rateType: 'fixed',
    coverLetter: 'I am applying to my own job which must be rejected by domain validation.',
  });
  assert.equal(selfApply.success, false);
  assert.equal(selfApply.code, 'SELF_APPLICATION_FORBIDDEN');

  // Cannot apply to draft job
  const draftApply = await submitProposalWithClient(freelancerSb, freelancerId, {
    jobId: draftJobId,
    bidAmount: 1500,
    rateType: 'fixed',
    coverLetter: 'Applying to a draft job should fail because only published jobs accept proposals.',
  });
  assert.equal(draftApply.success, false);
  assert.equal(draftApply.code, 'JOB_NOT_PUBLISHED');

  // Valid proposal submission
  const submitRes = await submitProposalWithClient(freelancerSb, freelancerId, {
    jobId,
    bidAmount: 2500,
    rateType: 'fixed',
    deliveryDays: 14,
    coverLetter:
      'I have 10 years of experience building TypeScript, Next.js, and Supabase PostgreSQL applications.',
  });
  assert.equal(submitRes.success, true);
  assert.ok(submitRes.proposal);
  const proposalId = submitRes.proposal.id;

  // Duplicate active proposal blocked
  const dupRes = await submitProposalWithClient(freelancerSb, freelancerId, {
    jobId,
    bidAmount: 2600,
    rateType: 'fixed',
    coverLetter:
      'Attempting a duplicate proposal on the same job while the first one is still active.',
  });
  assert.equal(dupRes.success, false);
  assert.equal(dupRes.code, 'DUPLICATE_PROPOSAL');

  // Freelancer cannot view job applicants
  const unauthorizedApplicants = await getJobApplicantsWithClient(freelancerSb, freelancerId, {
    jobId,
    status: 'all',
    pipelineTab: 'all',
    page: 1,
    limit: 20,
  });
  assert.equal(unauthorizedApplicants.success, false);
  assert.equal(unauthorizedApplicants.code, 'FORBIDDEN');

  // Client shortlists, advances stage, and saves private notes
  const shortlistRes = await shortlistProposalWithClient(clientSb, clientId, proposalId, true);
  assert.equal(shortlistRes.success, true);
  assert.equal(shortlistRes.isShortlisted, true);

  const stageRes = await updateProposalStageWithClient(
    clientSb,
    clientId,
    proposalId,
    'interviewing'
  );
  assert.equal(stageRes.success, true);
  assert.equal(stageRes.proposal?.status, 'interviewing');

  const notesRes = await saveProposalNotesWithClient(
    clientSb,
    clientId,
    proposalId,
    'Strong portfolio, schedule technical screen.'
  );
  assert.equal(notesRes.success, true);

  // Client sees clientNotes; Freelancer does NOT see clientNotes
  const clientView = await getProposalByIdWithClient(clientSb, clientId, proposalId);
  assert.equal(clientView.success, true);
  assert.equal(clientView.viewerRole, 'client');
  assert.equal(clientView.proposal?.clientNotes, 'Strong portfolio, schedule technical screen.');

  const freelancerView = await getProposalByIdWithClient(
    freelancerSb,
    freelancerId,
    proposalId
  );
  assert.equal(freelancerView.success, true);
  assert.equal(freelancerView.viewerRole, 'freelancer');
  assert.equal(freelancerView.proposal?.clientNotes, undefined);

  // List proposals as client
  const clientList = await listProposalsWithClient(clientSb, clientId, {
    as: 'client',
    pipelineTab: 'interviewing',
  });
  assert.equal(clientList.success, true);
  assert.equal(clientList.total, 1);
  assert.equal(clientList.proposals[0].freelancer?.fullName, 'Dev Freelancer');
});

test('Hiring domain: create_contract_offer, decline_contract_offer, and accept_contract_offer', async () => {
  const { db, clientId, freelancerId, jobId } = seedDb();
  const clientSb = db.asUser(clientId);
  const freelancerSb = db.asUser(freelancerId);

  const sub = await submitProposalWithClient(freelancerSb, freelancerId, {
    jobId,
    bidAmount: 85,
    rateType: 'hourly',
    coverLetter:
      'Experienced MCP architect ready to deliver Release 2 with full RLS and test coverage.',
  });
  assert.equal(sub.success, true);
  const proposalId = sub.proposal!.id;

  // Freelancer cannot send a contract offer
  const forbiddenOffer = await createContractOfferWithClient(freelancerSb, freelancerId, {
    proposalId,
    contractType: 'hourly',
    hourlyRate: 85,
    weeklyHourLimit: 30,
    allowManualTime: true,
  });
  assert.equal(forbiddenOffer.success, false);
  assert.equal(forbiddenOffer.code, 'FORBIDDEN');

  // Client sends hourly offer
  const offerRes = await createContractOfferWithClient(clientSb, clientId, {
    proposalId,
    contractType: 'hourly',
    hourlyRate: 90,
    weeklyHourLimit: 35,
    allowManualTime: true,
    offerMessage: 'Excited to work with you on Release 2!',
  });
  assert.equal(offerRes.success, true);
  assert.equal(offerRes.status, 'pending_offer');
  const contractId = offerRes.contractId!;

  // Client cannot accept their own offer
  const clientAccept = await acceptContractOfferWithClient(clientSb, clientId, contractId);
  assert.equal(clientAccept.success, false);
  assert.equal(clientAccept.code, 'FORBIDDEN');

  // Freelancer accepts offer -> contract active & proposal accepted
  const acceptRes = await acceptContractOfferWithClient(freelancerSb, freelancerId, contractId);
  assert.equal(acceptRes.success, true);
  assert.equal(acceptRes.status, 'active');

  const propAfter = await getProposalByIdWithClient(freelancerSb, freelancerId, proposalId);
  assert.equal(propAfter.proposal?.status, 'accepted');

  // Accepted proposal cannot be withdrawn or rejected
  const withdrawAfter = await withdrawProposalWithClient(freelancerSb, freelancerId, proposalId);
  assert.equal(withdrawAfter.success, false);
  assert.equal(withdrawAfter.code, 'INVALID_STATE_TRANSITION');

  const rejectAfter = await declineProposalWithClient(clientSb, clientId, proposalId, 'Too late');
  assert.equal(rejectAfter.success, false);
  assert.equal(rejectAfter.code, 'INVALID_STATE_TRANSITION');

  // Declining an already-active contract fails
  const declineActive = await declineContractOfferWithClient(
    freelancerSb,
    freelancerId,
    contractId,
    'Changed mind'
  );
  assert.equal(declineActive.success, false);
  assert.equal(declineActive.code, 'INVALID_STATE_TRANSITION');
});

test('Web MCP Handler: registers all 21 tools and executes Release 2 confirmation-gated hiring flow', async () => {
  const { db, clientId, freelancerId, jobId } = seedDb();

  const config: McpServerConfig = {
    nodeEnv: 'test',
    port: 3001,
    publicUrl: 'https://workspace.example.com',
    supabaseUrl: 'https://supabase.example.co',
    supabasePublishableKey: 'sb_publishable_test',
    allowedHosts: ['workspace.example.com'],
    allowedOrigins: ['chatgpt.com', 'claude.ai', 'claude.com'],
    expectedIssuer: 'https://supabase.example.co/auth/v1',
    trustProxy: true,
    rateLimit: {
      windowMs: 60_000,
      unauthIpLimit: 100,
      userLimit: 100,
      oauthClientLimit: 100,
    },
  };

  const handler = createWebMcpHandler({
    config,
    supabaseFactory: {
      createUserScopedClient: (accessToken: string) => {
        const parts = accessToken.split('.');
        const payload = JSON.parse(
          Buffer.from(parts[1] || '', 'base64url').toString('utf8')
        ) as { sub?: string };
        return db.asUser(payload.sub || freelancerId);
      },
    },
  });

  // Override auth verification via test-friendly JWT payload? No, authenticateBearerRequest
  // calls supabase.auth.getUser() on the factory! Let's check: authenticateBearerRequest
  // requires a JWT or calls getUser. Let's craft unsigned/dummy 3-part JWTs with `sub` = userId
  // and `aud` = 'authenticated', `iss` = 'https://supabase.example.co/auth/v1'.
  const makeJwt = (sub: string, client_id: string) => {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub,
        aud: 'authenticated',
        iss: 'https://supabase.example.co/auth/v1',
        exp: Math.floor(Date.now() / 1000) + 3600,
        client_id,
      })
    ).toString('base64url');
    return `${header}.${payload}.sig`;
  };

  const callMcp = async (
    actorId: string,
    oauthClientId: string,
    body: Record<string, unknown>
  ) => {
    const res = await handler(
      new Request('https://workspace.example.com/mcp', {
        method: 'POST',
        headers: {
          Host: 'workspace.example.com',
          Origin: 'https://claude.ai',
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${makeJwt(actorId, oauthClientId)}`,
        },
        body: JSON.stringify(body),
      })
    );
    assert.equal(res.status, 200);
    const text = await res.text();
    const dataLine = text
      .split('\n')
      .find((line) => line.startsWith('data: '));
    const jsonStr = dataLine ? dataLine.slice(6) : text;
    return JSON.parse(jsonStr);
  };

  // 1. tools/list includes all 31 tools (9 + 12 Release 2 + 10 Release 3)
  const listRes = await callMcp(freelancerId, 'claude-client', {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
  });
  const toolNames = (listRes.result.tools as Array<{ name: string }>).map((t) => t.name);
  assert.equal(toolNames.length, 31);
  for (const expected of [
    'submit_proposal',
    'list_my_proposals',
    'get_proposal_details',
    'get_job_applicants',
    'withdraw_proposal',
    'shortlist_freelancer',
    'update_proposal_stage',
    'reject_proposal',
    'save_proposal_notes',
    'create_contract_offer',
    'accept_contract_offer',
    'decline_contract_offer',
  ]) {
    assert.ok(toolNames.includes(expected), `Missing tool ${expected}`);
  }

  // 2. Freelancer submits proposal (step 1: preview -> step 2: confirm)
  const submitArgs = {
    jobId,
    bidAmount: 3000,
    rateType: 'fixed',
    deliveryDays: 10,
    coverLetter:
      'I can build and test the entire MCP Release 2 integration with zero regressions.',
  };

  const propPreview = await callMcp(freelancerId, 'claude-client', {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'submit_proposal', arguments: submitArgs },
  });
  assert.equal(propPreview.result.structuredContent.confirmationRequired, true);
  const submitToken = propPreview.result.structuredContent.confirmationToken as string;

  const propExec = await callMcp(freelancerId, 'claude-client', {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'submit_proposal',
      arguments: { ...submitArgs, confirmationToken: submitToken },
    },
  });
  assert.equal(propExec.result.structuredContent.submitted, true);
  const proposalId = propExec.result.structuredContent.proposal.id as string;

  // 3. Client reviews applicants & sends contract offer (2-step)
  const applicants = await callMcp(clientId, 'chatgpt-client', {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'get_job_applicants', arguments: { jobId } },
  });
  assert.equal(applicants.result.structuredContent.total, 1);

  const offerArgs = {
    proposalId,
    contractType: 'fixed',
    fixedPrice: 3000,
    offerMessage: 'Welcome aboard!',
  };
  const offerPreview = await callMcp(clientId, 'chatgpt-client', {
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'create_contract_offer', arguments: offerArgs },
  });
  assert.equal(offerPreview.result.structuredContent.confirmationRequired, true);
  const offerToken = offerPreview.result.structuredContent.confirmationToken as string;

  const offerExec = await callMcp(clientId, 'chatgpt-client', {
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: {
      name: 'create_contract_offer',
      arguments: { ...offerArgs, confirmationToken: offerToken },
    },
  });
  assert.equal(offerExec.result.structuredContent.created, true);
  const contractId = offerExec.result.structuredContent.contractId as string;

  // 4. Freelancer accepts contract offer (2-step)
  const acceptPreview = await callMcp(freelancerId, 'claude-client', {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'accept_contract_offer', arguments: { contractId } },
  });
  const acceptToken = acceptPreview.result.structuredContent.confirmationToken as string;

  const acceptExec = await callMcp(freelancerId, 'claude-client', {
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: {
      name: 'accept_contract_offer',
      arguments: { contractId, confirmationToken: acceptToken },
    },
  });
  assert.equal(acceptExec.result.structuredContent.accepted, true);
  assert.equal(acceptExec.result.structuredContent.status, 'active');
});
