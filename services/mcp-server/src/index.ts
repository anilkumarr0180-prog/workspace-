import { createServer } from 'node:http';
import { loadMcpConfig } from './config.ts';
import { createMcpHttpHandler } from './server.ts';

const config = loadMcpConfig();

const handler = createMcpHttpHandler({
  config,
  onAuditLog: (entry) => {
    console.log(JSON.stringify({ level: 'info', event: 'mcp_request', ...entry }));
  },
});

const httpServer = createServer((req, res) => {
  void handler(req, res);
});

httpServer.listen(config.port, () => {
  console.log(
    JSON.stringify({
      level: 'info',
      event: 'mcp_server_started',
      port: config.port,
      publicUrl: config.publicUrl,
    })
  );
});
