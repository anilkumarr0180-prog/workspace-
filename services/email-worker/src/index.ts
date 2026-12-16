import { createServer } from 'node:http';
import { processOutboxBatch } from '../../../lib/email/outbox-processor.ts';
import { logStructured } from '../../../packages/service-client/src/index.ts';
import type { ServiceHealthResponse } from '../../../packages/shared-types/src/index.ts';

const SERVICE_NAME = 'email-worker';
const PORT = Number(process.env.PORT || process.env.EMAIL_WORKER_PORT || 4009);
const HOSTNAME = process.env.HOSTNAME || '0.0.0.0';
const POLL_INTERVAL_MS = Math.max(1000, Number(process.env.POLL_INTERVAL_MS || 5000));
const BATCH_SIZE = Math.min(50, Math.max(1, Number(process.env.EMAIL_BATCH_SIZE || 10)));
const WORKER_ID = `email-worker-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;

let isRunning = true;
let lastBatchAt: string | null = null;
let lastError: string | null = null;
let activeTimer: NodeJS.Timeout | null = null;
let inFlight = false;

const healthServer = createServer((req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  if (req.method === 'GET' && url.pathname === '/health') {
    const body: ServiceHealthResponse = {
      status: isRunning ? 'ok' : 'degraded',
      service: SERVICE_NAME,
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
      details: {
        workerId: WORKER_ID,
        pollIntervalMs: POLL_INTERVAL_MS,
        lastBatchAt,
        lastError,
      },
    };
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(body));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

async function runPollCycle(): Promise<void> {
  if (!isRunning || inFlight) return;
  inFlight = true;
  try {
    const result = await processOutboxBatch({
      batchSize: BATCH_SIZE,
      workerId: WORKER_ID,
      lockTimeoutSeconds: 120,
      retryDelaySeconds: 30,
    });
    lastBatchAt = new Date().toISOString();
    lastError = null;

    if (result.claimedCount > 0) {
      logStructured('info', SERVICE_NAME, 'outbox_batch_processed', {
        workerId: WORKER_ID,
        claimedCount: result.claimedCount,
        sentCount: result.sentCount,
        failedCount: result.failedCount,
        suppressedCount: result.suppressedCount,
      });
    }
  } catch (err: unknown) {
    lastError = err instanceof Error ? err.message : String(err);
    logStructured('error', SERVICE_NAME, 'outbox_poll_error', {
      workerId: WORKER_ID,
      error: lastError,
    });
  } finally {
    inFlight = false;
  }
}

function scheduleNext(): void {
  if (!isRunning) return;
  activeTimer = setTimeout(async () => {
    await runPollCycle();
    scheduleNext();
  }, POLL_INTERVAL_MS);
}

function shutdown(signal: string): void {
  if (!isRunning) return;
  isRunning = false;
  if (activeTimer) {
    clearTimeout(activeTimer);
    activeTimer = null;
  }
  logStructured('info', SERVICE_NAME, 'shutdown_initiated', { signal, workerId: WORKER_ID });
  healthServer.close(() => {
    logStructured('info', SERVICE_NAME, 'shutdown_complete', { workerId: WORKER_ID });
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

healthServer.listen(PORT, HOSTNAME, () => {
  logStructured('info', SERVICE_NAME, 'worker_started', {
    workerId: WORKER_ID,
    port: PORT,
    hostname: HOSTNAME,
    pollIntervalMs: POLL_INTERVAL_MS,
    emailProvider: process.env.EMAIL_PROVIDER || 'mailpit',
  });
  void runPollCycle().then(() => scheduleNext());
});
