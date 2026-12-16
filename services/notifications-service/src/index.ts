import { createServer } from 'node:http';
import { createNotificationsHandler } from './server.ts';
import { logStructured } from '../../../packages/service-client/src/index.ts';

const SERVICE_NAME = 'notifications-service';
const PORT = Number(process.env.PORT || process.env.NOTIFICATIONS_PORT || 4008);
const HOSTNAME = process.env.HOSTNAME || '0.0.0.0';

const handler = createNotificationsHandler();
const server = createServer((req, res) => {
  void handler(req, res);
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logStructured('info', SERVICE_NAME, 'shutdown_initiated', { signal });
  server.close(() => {
    logStructured('info', SERVICE_NAME, 'shutdown_complete');
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.listen(PORT, HOSTNAME, () => {
  logStructured('info', SERVICE_NAME, 'service_started', {
    port: PORT,
    hostname: HOSTNAME,
  });
});
