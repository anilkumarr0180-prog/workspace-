import { createWebMcpHandler } from '@/lib/mcp/web-handler';
import { loadMcpConfig } from '@/services/mcp-server/src/config.ts';

let cachedHandler: ((req: Request) => Promise<Response>) | null = null;

function getMcpHandler() {
  if (!cachedHandler) {
    const config = loadMcpConfig();
    cachedHandler = createWebMcpHandler({
      config,
      onAuditLog: (entry) => {
        console.log(JSON.stringify({ level: 'info', event: 'mcp_request', ...entry }));
      },
    });
  }
  return cachedHandler;
}

export async function GET(req: Request): Promise<Response> {
  return getMcpHandler()(req);
}

export async function POST(req: Request): Promise<Response> {
  return getMcpHandler()(req);
}

export async function DELETE(req: Request): Promise<Response> {
  return getMcpHandler()(req);
}

export async function OPTIONS(req: Request): Promise<Response> {
  return getMcpHandler()(req);
}
