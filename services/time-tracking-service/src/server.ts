import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createPublicClient,
  verifyBearerUser,
  type BearerVerificationResult,
} from '../../../packages/supabase-kit/src/index.ts';
import type { ServiceHealthResponse } from '../../../packages/shared-types/src/index.ts';
import {
  getISTDayBoundsUtc,
  mapStopTimerV2RpcResponse,
  mapRecordScreenshotSlotRpcResponse,
} from '../../../lib/time-tracking-feedback.ts';

const SERVICE_NAME = 'time-tracking-service';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TimeTrackingServerDeps {
  env?: Record<string, string | undefined>;
  getPublicClient?: () => SupabaseClient;
  verifyBearer?: (authHeader: string | undefined) => Promise<BearerVerificationResult>;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return null;
  }
}

export function createTimeTrackingHandler(deps: TimeTrackingServerDeps = {}) {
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
        const { error } = await supabase.from('active_timer_sessions').select('id').limit(1);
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

    // All remaining endpoints require authenticated Bearer JWT
    const auth = await verifyUser(req.headers.authorization);
    if (!auth.ok) {
      sendJson(res, 401, {
        success: false,
        error: auth.error || 'Authentication required.',
        code: 'UNAUTHENTICATED',
      });
      return;
    }

    const { userId, supabase } = auth.context;

    // 1. GET /timer/active
    if (method === 'GET' && pathname === '/timer/active') {
      const { data, error } = await supabase
        .from('active_timer_sessions')
        .select('id, contract_id, freelancer_id, start_time, memo, created_at, contracts (title)')
        .eq('freelancer_id', userId)
        .maybeSingle();

      if (error) {
        sendJson(res, 500, { success: false, error: error.message });
        return;
      }

      if (!data) {
        sendJson(res, 200, { success: true, session: null });
        return;
      }

      const contractJoin = (data as unknown as {
        contracts?: { title?: string } | Array<{ title?: string }> | null;
      }).contracts;
      const contractTitle = Array.isArray(contractJoin) ? contractJoin[0]?.title : contractJoin?.title;

      sendJson(res, 200, {
        success: true,
        session: {
          id: data.id,
          contractId: data.contract_id,
          contractTitle: contractTitle || undefined,
          freelancerId: data.freelancer_id,
          startTime: data.start_time,
          memo: data.memo,
          createdAt: data.created_at,
        },
      });
      return;
    }

    // 2. POST /timer/start
    if (method === 'POST' && pathname === '/timer/start') {
      const body = await readJsonBody(req);
      if (!body) {
        sendJson(res, 400, { success: false, error: 'Invalid JSON payload' });
        return;
      }

      const contractId = typeof body.contractId === 'string' ? body.contractId.trim() : '';
      const memo = typeof body.memo === 'string' ? body.memo.trim() : '';

      if (!contractId || !UUID_REGEX.test(contractId)) {
        sendJson(res, 400, { success: false, error: 'Invalid contract ID format.', code: 'INVALID_ID' });
        return;
      }

      const { data, error } = await supabase.rpc('start_timer_session', {
        p_contract_id: contractId,
        p_memo: memo,
      });

      if (error) {
        let code = 'DATABASE_ERROR';
        let status = 400;
        if (error.code === '23505') {
          code = 'CONCURRENT_SESSION_EXISTS';
          status = 409;
        } else if (error.code === '42501') {
          code = 'UNAUTHORIZED';
          status = 403;
        } else if (error.code === '22023') {
          code = 'INELIGIBLE_CONTRACT';
        }
        sendJson(res, status, { success: false, error: error.message, code });
        return;
      }

      const sessionRow = data as {
        id: string;
        contract_id: string;
        freelancer_id: string;
        start_time: string;
        memo: string;
        created_at: string;
      };

      sendJson(res, 201, {
        success: true,
        session: {
          id: sessionRow.id,
          contractId: sessionRow.contract_id,
          freelancerId: sessionRow.freelancer_id,
          startTime: sessionRow.start_time,
          memo: sessionRow.memo,
          createdAt: sessionRow.created_at,
        },
      });
      return;
    }

    // 3. POST /timer/stop
    if (method === 'POST' && pathname === '/timer/stop') {
      const body = await readJsonBody(req);
      if (!body) {
        sendJson(res, 400, { success: false, error: 'Invalid JSON payload' });
        return;
      }
      const trimmedMemo = typeof body.memo === 'string' && body.memo.trim() ? body.memo.trim() : null;

      const v2Res = await supabase.rpc('stop_timer_session_v2', {
        p_memo: trimmedMemo,
      });
      const mapped = mapStopTimerV2RpcResponse({
        data: v2Res.data,
        error: v2Res.error,
      });
      sendJson(res, mapped.success ? 200 : 400, mapped);
      return;
    }

    // 4. POST /timer/discard
    if (method === 'POST' && pathname === '/timer/discard') {
      const { error } = await supabase.rpc('discard_timer_session');
      if (error) {
        sendJson(res, 400, { success: false, error: error.message });
        return;
      }
      sendJson(res, 200, { success: true });
      return;
    }

    // 5. GET /time-entries?contractId=...
    if (method === 'GET' && pathname === '/time-entries') {
      const contractId = (url.searchParams.get('contractId') || '').trim();
      if (!contractId || !UUID_REGEX.test(contractId)) {
        sendJson(res, 400, { success: false, entries: [], total: 0, error: 'Invalid contract ID format.' });
        return;
      }

      const { data, count, error } = await supabase
        .from('time_entries')
        .select(
          'id, contract_id, timesheet_id, freelancer_id, start_time, end_time, duration_minutes, memo, source, created_at',
          { count: 'exact' }
        )
        .eq('contract_id', contractId)
        .order('start_time', { ascending: false });

      if (error) {
        sendJson(res, 400, { success: false, entries: [], total: 0, error: error.message });
        return;
      }

      const entries = (data || []).map((row) => ({
        id: row.id,
        contractId: row.contract_id,
        timesheetId: row.timesheet_id || undefined,
        freelancerId: row.freelancer_id,
        startTime: row.start_time,
        endTime: row.end_time,
        durationMinutes: Number(row.duration_minutes),
        memo: row.memo || '',
        source: row.source as 'timer' | 'manual',
        createdAt: row.created_at,
      }));

      sendJson(res, 200, { success: true, entries, total: count ?? entries.length });
      return;
    }

    // 6. POST /time-entries/manual
    if (method === 'POST' && pathname === '/time-entries/manual') {
      const body = await readJsonBody(req);
      if (!body) {
        sendJson(res, 400, { success: false, error: 'Invalid JSON payload' });
        return;
      }

      const contractId = typeof body.contractId === 'string' ? body.contractId.trim() : '';
      const date = typeof body.date === 'string' ? body.date : '';
      const startTime = typeof body.startTime === 'string' ? body.startTime : '';
      const endTime = typeof body.endTime === 'string' ? body.endTime : '';
      const memo = typeof body.memo === 'string' ? body.memo.trim() : '';

      if (!contractId || !UUID_REGEX.test(contractId)) {
        sendJson(res, 400, { success: false, error: 'Invalid contract ID' });
        return;
      }
      if (!date || !startTime || !endTime) {
        sendJson(res, 400, { success: false, error: 'Date, start time, and end time are required' });
        return;
      }
      if (memo.length < 3) {
        sendJson(res, 400, { success: false, error: 'A work memo of at least 3 characters is required' });
        return;
      }

      const { data, error } = await supabase.rpc('log_manual_time', {
        p_contract_id: contractId,
        p_date: date,
        p_start_time: startTime,
        p_end_time: endTime,
        p_memo: memo,
      });

      if (error) {
        sendJson(res, 400, { success: false, error: error.message });
        return;
      }

      const resObj = data as { entry_id?: string; duration_minutes?: number } | null;
      sendJson(res, 201, {
        success: true,
        entryId: resObj?.entry_id,
        durationMinutes: resObj?.duration_minutes,
      });
      return;
    }

    // 7. GET /work-diary?contractId=...&date=...&startDate=...&endDate=...
    if (method === 'GET' && pathname === '/work-diary') {
      const contractId = (url.searchParams.get('contractId') || '').trim();
      const date = url.searchParams.get('date') || undefined;
      const startDate = url.searchParams.get('startDate') || undefined;
      const endDate = url.searchParams.get('endDate') || undefined;

      if (!contractId || !UUID_REGEX.test(contractId)) {
        sendJson(res, 400, { success: false, slots: [], error: 'Invalid contract ID' });
        return;
      }

      // User-scoped RLS check on contract participation
      const { data: contract, error: contractErr } = await supabase
        .from('contracts')
        .select('id, title, contract_type, hourly_rate, weekly_hour_limit, allow_manual_time, status, client_id, freelancer_id')
        .eq('id', contractId)
        .single();

      if (contractErr || !contract) {
        sendJson(res, 404, { success: false, slots: [], error: 'Contract not found' });
        return;
      }

      let slotQuery = supabase
        .from('work_diary_slots')
        .select('*')
        .eq('contract_id', contractId);

      if (date) {
        const { startUtc, endUtc } = getISTDayBoundsUtc(date);
        slotQuery = slotQuery.gte('slot_time', startUtc).lte('slot_time', endUtc);
      } else if (startDate && endDate) {
        const { startUtc } = getISTDayBoundsUtc(startDate);
        const { endUtc } = getISTDayBoundsUtc(endDate);
        slotQuery = slotQuery.gte('slot_time', startUtc).lte('slot_time', endUtc);
      }

      const [{ data: rawSlots }, { data: dbTimeEntries }] = await Promise.all([
        slotQuery.order('slot_time', { ascending: true }),
        supabase
          .from('time_entries')
          .select('id, contract_id, timesheet_id, freelancer_id, start_time, end_time, duration_minutes, memo, source, created_at')
          .eq('contract_id', contractId)
          .order('start_time', { ascending: true }),
      ]);

      sendJson(res, 200, {
        success: true,
        contract,
        slots: rawSlots || [],
        timeEntries: dbTimeEntries || [],
      });
      return;
    }

    // 8. POST /work-diary/slots
    if (method === 'POST' && pathname === '/work-diary/slots') {
      const body = await readJsonBody(req);
      if (!body) {
        sendJson(res, 400, { success: false, error: 'Invalid JSON payload' });
        return;
      }

      const contractId = typeof body.contractId === 'string' ? body.contractId.trim() : '';
      if (!contractId || !UUID_REGEX.test(contractId)) {
        sendJson(res, 400, { success: false, error: 'Invalid contract ID format.', code: 'INVALID_ID' });
        return;
      }

      const durationMinutes = typeof body.durationMinutes === 'number' ? body.durationMinutes : 10;
      const activityScore = typeof body.activityScore === 'number' ? body.activityScore : 0;
      const keystrokesCount = typeof body.keystrokesCount === 'number' ? body.keystrokesCount : 0;
      const mouseClicksCount = typeof body.mouseClicksCount === 'number' ? body.mouseClicksCount : 0;

      const rpcRes = await supabase.rpc('record_work_diary_screenshot_slot', {
        p_contract_id: contractId,
        p_slot_time: typeof body.slotTime === 'string' && body.slotTime ? body.slotTime : new Date().toISOString(),
        p_duration_minutes: Math.min(60, Math.max(1, durationMinutes)),
        p_activity_score: Math.min(10, Math.max(0, Math.round(activityScore))),
        p_keystrokes_count: Math.max(0, Math.round(keystrokesCount)),
        p_mouse_clicks_count: Math.max(0, Math.round(mouseClicksCount)),
        p_memo: typeof body.memo === 'string' && body.memo.trim() ? body.memo.trim() : 'Active work session',
        p_screenshot_url: typeof body.screenshotUrl === 'string' && body.screenshotUrl.trim() ? body.screenshotUrl.trim() : null,
      });

      const mapped = mapRecordScreenshotSlotRpcResponse({
        data: rpcRes.data,
        error: rpcRes.error,
      });
      sendJson(res, mapped.success ? 201 : 400, mapped);
      return;
    }

    // 9. DELETE /work-diary/slots/:slotId
    const deleteSlotMatch = pathname.match(/^\/work-diary\/slots\/([^/]+)$/);
    if (method === 'DELETE' && deleteSlotMatch) {
      const slotId = decodeURIComponent(deleteSlotMatch[1]).trim();
      if (!UUID_REGEX.test(slotId)) {
        sendJson(res, 400, { success: false, error: 'Invalid slot ID' });
        return;
      }

      const { data, error } = await supabase.rpc('delete_work_diary_slot', {
        p_slot_id: slotId,
      });
      if (error) {
        sendJson(res, 400, { success: false, error: error.message });
        return;
      }
      const resObj = data as { deducted_minutes?: number } | null;
      sendJson(res, 200, { success: true, deductedMinutes: resObj?.deducted_minutes });
      return;
    }

    // 10. GET /timesheets/freelancer (Weekly timesheet retrieval — read-only, no financial mutations)
    if (method === 'GET' && pathname === '/timesheets/freelancer') {
      const { data, error } = await supabase
        .from('timesheets')
        .select(`
          id,
          contract_id,
          freelancer_id,
          week_start_date,
          week_end_date,
          total_minutes,
          hourly_rate,
          total_amount,
          status,
          submitted_at,
          approved_at,
          paid_at,
          dispute_reason,
          created_at,
          updated_at,
          contracts ( id, title, client_id )
        `)
        .eq('freelancer_id', userId)
        .order('week_start_date', { ascending: false });

      if (error) {
        sendJson(res, 500, { success: false, timesheets: [], error: error.message });
        return;
      }

      sendJson(res, 200, { success: true, timesheets: data || [] });
      return;
    }

    // 11. GET /timesheets/contract/:contractId (Weekly timesheet retrieval — read-only, no financial mutations)
    const contractTsMatch = pathname.match(/^\/timesheets\/contract\/([^/]+)$/);
    if (method === 'GET' && contractTsMatch) {
      const contractId = decodeURIComponent(contractTsMatch[1]).trim();
      if (!UUID_REGEX.test(contractId)) {
        sendJson(res, 400, { success: false, timesheets: [], error: 'Invalid contract ID' });
        return;
      }

      const { data, error } = await supabase
        .from('timesheets')
        .select('*')
        .eq('contract_id', contractId)
        .order('week_start_date', { ascending: false });

      if (error) {
        sendJson(res, 400, { success: false, timesheets: [], error: error.message });
        return;
      }

      sendJson(res, 200, { success: true, timesheets: data || [] });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  };
}
