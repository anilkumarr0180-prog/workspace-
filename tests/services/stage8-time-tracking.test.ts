import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createTimeTrackingHandler } from '../../services/time-tracking-service/src/server.ts';

const FREELANCER_ID = '11111111-1111-4111-8111-111111111111';
const CONTRACT_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_CONTRACT_ID = '99999999-9999-4999-8999-999999999999';
const SESSION_ID = '33333333-3333-4333-8333-333333333333';
const SLOT_ID = '44444444-4444-4444-8444-444444444444';
const ENTRY_ID = '55555555-5555-4555-8555-555555555555';

test('Stage 8: time-tracking-service enforces auth, timer lifecycle, <60s discard, manual entries, work diary, and timesheet reads', async () => {
  let activeSession: Record<string, unknown> | null = null;
  let nextStopMode: 'under60' | 'over60' = 'under60';

  const mockSupabase = {
    rpc: async (name: string, args?: Record<string, unknown>) => {
      if (name === 'start_timer_session') {
        if (activeSession) {
          return { data: null, error: { code: '23505', message: 'Concurrent timer session exists' } };
        }
        activeSession = {
          id: SESSION_ID,
          contract_id: args?.p_contract_id,
          freelancer_id: FREELANCER_ID,
          start_time: new Date().toISOString(),
          memo: args?.p_memo || '',
          created_at: new Date().toISOString(),
        };
        return { data: activeSession, error: null };
      }

      if (name === 'stop_timer_session_v2') {
        activeSession = null;
        if (nextStopMode === 'under60') {
          return {
            data: {
              success: true,
              outcome: 'discarded',
              discard_reason: 'under_60_seconds',
            },
            error: null,
          };
        }
        return {
          data: {
            success: true,
            outcome: 'saved',
            entry: {
              id: ENTRY_ID,
              contract_id: CONTRACT_ID,
              freelancer_id: FREELANCER_ID,
              start_time: new Date(Date.now() - 120_000).toISOString(),
              end_time: new Date().toISOString(),
              duration_minutes: 2,
              memo: args?.p_memo || 'Worked on API',
              source: 'timer',
              created_at: new Date().toISOString(),
            },
          },
          error: null,
        };
      }

      if (name === 'discard_timer_session') {
        activeSession = null;
        return { data: { success: true }, error: null };
      }

      if (name === 'log_manual_time') {
        return { data: { entry_id: ENTRY_ID, duration_minutes: 60 }, error: null };
      }

      if (name === 'record_work_diary_screenshot_slot') {
        return {
          data: {
            success: true,
            outcome: 'inserted',
            duplicate: false,
            slot: {
              id: SLOT_ID,
              contract_id: args?.p_contract_id,
              slot_time: args?.p_slot_time,
              duration_minutes: args?.p_duration_minutes,
              activity_score: args?.p_activity_score,
            },
          },
          error: null,
        };
      }

      if (name === 'delete_work_diary_slot') {
        return { data: { deducted_minutes: 10 }, error: null };
      }

      return { data: null, error: null };
    },
    from(table: string) {
      if (table === 'active_timer_sessions') {
        return {
          select: () => ({
            limit: async () => ({ data: [], error: null }),
            eq: () => ({
              maybeSingle: async () => ({
                data: activeSession ? { ...activeSession, contracts: { title: 'Hourly Contract' } } : null,
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'contracts') {
        return {
          select: () => ({
            eq: (_c: string, val: string) => ({
              single: async () =>
                val === CONTRACT_ID
                  ? { data: { id: CONTRACT_ID, title: 'Hourly Contract' }, error: null }
                  : { data: null, error: { message: 'Not found' } },
            }),
          }),
        };
      }
      if (table === 'time_entries') {
        return {
          select: () => ({
            eq: () => ({
              order: async () => ({
                data: [
                  {
                    id: ENTRY_ID,
                    contract_id: CONTRACT_ID,
                    freelancer_id: FREELANCER_ID,
                    start_time: '2026-12-10T10:00:00.000Z',
                    end_time: '2026-12-10T11:00:00.000Z',
                    duration_minutes: 60,
                    memo: 'Built API',
                    source: 'manual',
                    created_at: '2026-12-10T11:00:00.000Z',
                  },
                ],
                count: 1,
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'work_diary_slots') {
        const q = {
          gte: () => q,
          lte: () => q,
          order: async () => ({ data: [{ id: SLOT_ID, contract_id: CONTRACT_ID }], error: null }),
        };
        return {
          select: () => ({
            eq: () => q,
          }),
        };
      }
      if (table === 'timesheets') {
        return {
          select: () => ({
            eq: () => ({
              order: async () => ({
                data: [{ id: 'ts-1', contract_id: CONTRACT_ID, total_minutes: 120, status: 'draft' }],
                error: null,
              }),
            }),
          }),
        };
      }
      return {};
    },
  };

  const handler = createTimeTrackingHandler({
    getPublicClient: () => mockSupabase as never,
    verifyBearer: async (authHeader) => {
      if (authHeader !== 'Bearer valid') {
        return { ok: false, status: 401, error: 'Missing or invalid token' };
      }
      return {
        ok: true,
        context: {
          userId: FREELANCER_ID,
          email: 'dev@example.com',
          accessToken: 'valid',
          supabase: mockSupabase as never,
        },
      };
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

    // 2. Unauthenticated -> 401
    assert.equal((await fetch(`${baseUrl}/timer/active`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/timer/start`, { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await fetch(`${baseUrl}/timesheets/freelancer`)).status, 401);

    const authHeaders = { Authorization: 'Bearer valid', 'Content-Type': 'application/json' };

    // 3. Start timer -> 201, duplicate start -> 409
    const start1 = await fetch(`${baseUrl}/timer/start`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ contractId: CONTRACT_ID, memo: 'Working' }),
    });
    assert.equal(start1.status, 201);

    const startDup = await fetch(`${baseUrl}/timer/start`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ contractId: CONTRACT_ID, memo: 'Duplicate' }),
    });
    assert.equal(startDup.status, 409);

    // 4. Active timer persistence across tabs/refreshes
    const active1 = await fetch(`${baseUrl}/timer/active`, { headers: authHeaders });
    const active2 = await fetch(`${baseUrl}/timer/active`, { headers: authHeaders });
    assert.equal(active1.status, 200);
    assert.equal(active2.status, 200);
    const activeJson1 = (await active1.json()) as { session?: { id: string } };
    const activeJson2 = (await active2.json()) as { session?: { id: string } };
    assert.equal(activeJson1.session?.id, SESSION_ID);
    assert.equal(activeJson2.session?.id, SESSION_ID);

    // 5. Stop under 60s -> outcome: 'discarded', discardReason: 'under_60_seconds'
    nextStopMode = 'under60';
    const stopShort = await fetch(`${baseUrl}/timer/stop`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ memo: 'Short' }),
    });
    assert.equal(stopShort.status, 200);
    const stopShortJson = (await stopShort.json()) as { outcome?: string; discardReason?: string };
    assert.equal(stopShortJson.outcome, 'discarded');
    assert.equal(stopShortJson.discardReason, 'under_60_seconds');

    // 6. Start & stop >= 60s -> outcome: 'saved'
    await fetch(`${baseUrl}/timer/start`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ contractId: CONTRACT_ID }),
    });
    nextStopMode = 'over60';
    const stopLong = await fetch(`${baseUrl}/timer/stop`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ memo: 'Completed feature' }),
    });
    assert.equal(stopLong.status, 200);
    const stopLongJson = (await stopLong.json()) as { outcome?: string };
    assert.equal(stopLongJson.outcome, 'saved');

    // 7. Discard
    const discardRes = await fetch(`${baseUrl}/timer/discard`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(discardRes.status, 200);

    // 8. Manual time entry & listing
    const manualRes = await fetch(`${baseUrl}/time-entries/manual`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        contractId: CONTRACT_ID,
        date: '2026-12-10',
        startTime: '10:00',
        endTime: '11:00',
        memo: 'Manual API work',
      }),
    });
    assert.equal(manualRes.status, 201);

    const listEntries = await fetch(`${baseUrl}/time-entries?contractId=${CONTRACT_ID}`, {
      headers: authHeaders,
    });
    assert.equal(listEntries.status, 200);
    const entriesJson = (await listEntries.json()) as { total: number };
    assert.equal(entriesJson.total, 1);

    // 9. Work diary RLS & screenshot slot recording/deletion
    const diaryForbidden = await fetch(`${baseUrl}/work-diary?contractId=${OTHER_CONTRACT_ID}`, {
      headers: authHeaders,
    });
    assert.equal(diaryForbidden.status, 404);

    const diaryOk = await fetch(`${baseUrl}/work-diary?contractId=${CONTRACT_ID}&date=2026-12-10`, {
      headers: authHeaders,
    });
    assert.equal(diaryOk.status, 200);

    const slotRes = await fetch(`${baseUrl}/work-diary/slots`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        contractId: CONTRACT_ID,
        slotTime: '2026-12-10T10:10:00.000Z',
        activityScore: 8,
        keystrokesCount: 120,
        mouseClicksCount: 40,
        memo: 'Coding',
        screenshotUrl: 'https://storage.local/shot.webp',
      }),
    });
    assert.equal(slotRes.status, 201);

    const delSlot = await fetch(`${baseUrl}/work-diary/slots/${SLOT_ID}`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(delSlot.status, 200);

    // 10. Weekly timesheet retrieval (read-only)
    const tsFreelancer = await fetch(`${baseUrl}/timesheets/freelancer`, { headers: authHeaders });
    assert.equal(tsFreelancer.status, 200);
    const tsContract = await fetch(`${baseUrl}/timesheets/contract/${CONTRACT_ID}`, { headers: authHeaders });
    assert.equal(tsContract.status, 200);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});
