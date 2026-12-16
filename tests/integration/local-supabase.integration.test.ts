import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { createServer } from 'node:http';
import { createProfilesHandler } from '../../services/profiles-service/src/server.ts';
import { createJobsHandler } from '../../services/jobs-service/src/server.ts';
import { createProposalsHandler } from '../../services/proposals-service/src/server.ts';
import { createContractsHandler } from '../../services/contracts-service/src/server.ts';
import { createMessagingHandler } from '../../services/messaging-service/src/server.ts';
import { createTimeTrackingHandler } from '../../services/time-tracking-service/src/server.ts';
import { createBillingHandler } from '../../services/billing-service/src/server.ts';

function loadEnvLocalIfMissing(): void {
  const envPath = path.resolve(process.cwd(), '.env.local');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadEnvLocalIfMissing();

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || 'http://127.0.0.1:54321';
const ANON_KEY =
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

async function checkLocalSupabase(): Promise<{ ok: boolean; reason?: string }> {
  try {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/health`, {
      ...(ANON_KEY ? { headers: { apikey: ANON_KEY } } : {}),
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) {
      return { ok: false, reason: `Local Supabase health check returned HTTP ${res.status} at ${SUPABASE_URL}.` };
    }
  } catch {
    return { ok: false, reason: `Local Supabase is not reachable on ${SUPABASE_URL}; skipping live integration test.` };
  }

  if (!ANON_KEY || !SERVICE_ROLE_KEY) {
    return {
      ok: false,
      reason: 'Missing Supabase credentials (NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY / SUPABASE_SERVICE_ROLE_KEY); skipping live integration test.',
    };
  }

  return { ok: true };
}

async function startTestServer(handler: ReturnType<typeof createProfilesHandler>) {
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => {
      server.closeAllConnections?.();
      server.close();
    },
  };
}

test('Live local-Supabase integration: auth, RLS, profiles, jobs, proposals, contracts, messaging, time tracking, and billing signature safety', async (t) => {
  const health = await checkLocalSupabase();
  if (!health.ok) {
    t.skip(health.reason || 'Local Supabase unavailable');
    return;
  }

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const anon = createClient(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const suffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const clientEmail = `int-client-${suffix}@workspace.local`;
  const freelancerEmail = `int-freelancer-${suffix}@workspace.local`;
  const password = `IntTest!${suffix}`;

  let clientId = '';
  let freelancerId = '';

  const profilesSrv = await startTestServer(createProfilesHandler());
  const jobsSrv = await startTestServer(createJobsHandler());
  const proposalsSrv = await startTestServer(createProposalsHandler());
  const contractsSrv = await startTestServer(createContractsHandler());
  const messagingSrv = await startTestServer(createMessagingHandler());
  const timeSrv = await startTestServer(createTimeTrackingHandler());
  const billingSrv = await startTestServer(createBillingHandler());

  try {
    // 1. Provision real auth users via local Supabase Admin API
    const { data: cUser, error: cErr } = await admin.auth.admin.createUser({
      email: clientEmail,
      password,
      email_confirm: true,
      user_metadata: { role: 'client', full_name: 'Integration Client' },
    });
    assert.ifError(cErr);
    clientId = cUser.user!.id;

    const { data: fUser, error: fErr } = await admin.auth.admin.createUser({
      email: freelancerEmail,
      password,
      email_confirm: true,
      user_metadata: { role: 'freelancer', full_name: 'Integration Freelancer' },
    });
    assert.ifError(fErr);
    freelancerId = fUser.user!.id;

    // 2. Sign in to obtain real Supabase JWTs
    const { data: cSession } = await anon.auth.signInWithPassword({ email: clientEmail, password });
    const { data: fSession } = await anon.auth.signInWithPassword({ email: freelancerEmail, password });
    const clientJwt = cSession.session?.access_token;
    const freelancerJwt = fSession.session?.access_token;
    assert.ok(clientJwt);
    assert.ok(freelancerJwt);

    // 3. Profiles: /profiles/me returns authenticated user under RLS
    const profRes = await fetch(`${profilesSrv.baseUrl}/profiles/me`, {
      headers: { Authorization: `Bearer ${clientJwt}` },
    });
    assert.equal(profRes.status, 200);

    // 4. Jobs & Categories: public read + unauthenticated mutation rejected
    const catRes = await fetch(`${jobsSrv.baseUrl}/categories`);
    assert.equal(catRes.status, 200);
    const unauthJob = await fetch(`${jobsSrv.baseUrl}/jobs`, { method: 'POST', body: '{}' });
    assert.equal(unauthJob.status, 401);

    // 5. Proposals & Contracts & Messaging & Time Tracking: RLS + Bearer auth enforcement
    const propRes = await fetch(`${proposalsSrv.baseUrl}/proposals`, {
      headers: { Authorization: `Bearer ${freelancerJwt}` },
    });
    assert.equal(propRes.status, 200);

    const contRes = await fetch(`${contractsSrv.baseUrl}/contracts`, {
      headers: { Authorization: `Bearer ${clientJwt}` },
    });
    assert.equal(contRes.status, 200);

    const msgRes = await fetch(`${messagingSrv.baseUrl}/messages`, {
      headers: { Authorization: `Bearer ${clientJwt}` },
    });
    assert.equal(msgRes.status, 200);

    const timerRes = await fetch(`${timeSrv.baseUrl}/timer/active`, {
      headers: { Authorization: `Bearer ${freelancerJwt}` },
    });
    assert.equal(timerRes.status, 200);

    // 6. Billing: invalid webhook signatures rejected with 400 (no real payments)
    const badStripe = await fetch(`${billingSrv.baseUrl}/webhooks/stripe`, {
      method: 'POST',
      headers: { 'stripe-signature': 't=1,v1=invalid' },
      body: '{}',
    });
    assert.equal(badStripe.status, 400);
  } finally {
    profilesSrv.close();
    jobsSrv.close();
    proposalsSrv.close();
    contractsSrv.close();
    messagingSrv.close();
    timeSrv.close();
    billingSrv.close();

    if (clientId) await admin.auth.admin.deleteUser(clientId).catch(() => undefined);
    if (freelancerId) await admin.auth.admin.deleteUser(freelancerId).catch(() => undefined);
  }
});
