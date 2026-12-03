import { createWebMcpHandler } from '@/lib/mcp/web-handler';
import { loadMcpConfig } from '@/services/mcp-server/src/config.ts';

let cachedHandler: ((req: Request) => Promise<Response>) | null = null;

function getMetadataHandler() {
  if (!cachedHandler) {
    const config = loadMcpConfig();
    cachedHandler = createWebMcpHandler({ config });
  }
  return cachedHandler;
}

export async function GET(req: Request): Promise<Response> {
  return getMetadataHandler()(req);
}

export async function OPTIONS(req: Request): Promise<Response> {
  return getMetadataHandler()(req);
}
