export interface McpRateLimitConfig {
  windowMs: number;
  unauthIpLimit: number;
  userLimit: number;
  oauthClientLimit: number;
}

export interface McpServerConfig {
  nodeEnv: string;
  port: number;
  publicUrl: string;
  supabaseUrl: string;
  supabaseInternalUrl?: string;
  supabasePublishableKey: string;
  allowedHosts: string[];
  allowedOrigins: string[];
  expectedIssuer: string;
  expectedAudience?: string;
  trustProxy: boolean;
  rateLimit: McpRateLimitConfig;
}

function parseCsvList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function loadMcpConfig(env: NodeJS.ProcessEnv = process.env): McpServerConfig {
  const nodeEnv = env.NODE_ENV || 'development';
  const isProd = nodeEnv === 'production';

  const port = Number(env.PORT || env.MCP_PORT || 4000);
  const publicUrl = (env.MCP_PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, '');
  const supabaseUrl = (env.NEXT_PUBLIC_SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const supabasePublishableKey = (
    env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    ''
  ).trim();

  if (!supabaseUrl) {
    throw new Error('Missing NEXT_PUBLIC_SUPABASE_URL environment variable.');
  }
  if (!supabasePublishableKey) {
    throw new Error(
      'Missing NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY (or NEXT_PUBLIC_SUPABASE_ANON_KEY) environment variable.'
    );
  }

  const configuredHosts = parseCsvList(env.MCP_ALLOWED_HOSTS);
  if (isProd && configuredHosts.length === 0) {
    throw new Error(
      'MCP_ALLOWED_HOSTS must be explicitly configured in production to prevent DNS rebinding.'
    );
  }
  const allowedHosts =
    configuredHosts.length > 0
      ? configuredHosts
      : ['localhost', '127.0.0.1', '[::1]'];

  const configuredOrigins = parseCsvList(env.MCP_ALLOWED_ORIGINS);
  // In production, do not allow arbitrary browser origins unless explicitly configured.
  const allowedOrigins =
    configuredOrigins.length > 0
      ? configuredOrigins
      : isProd
      ? []
      : ['localhost', '127.0.0.1', '[::1]'];

  const expectedIssuer = (
    env.MCP_EXPECTED_ISSUER || `${supabaseUrl}/auth/v1`
  ).replace(/\/+$/, '');

  const expectedAudience = env.MCP_EXPECTED_AUDIENCE?.trim() || undefined;
  const supabaseInternalUrl =
    (env.SUPABASE_INTERNAL_URL || '').trim().replace(/\/+$/, '') ||
    supabaseUrl;

  return {
    nodeEnv,
    port,
    publicUrl,
    supabaseUrl,
    supabaseInternalUrl,
    supabasePublishableKey,
    allowedHosts,
    allowedOrigins,
    expectedIssuer,
    expectedAudience,
    trustProxy: env.MCP_TRUST_PROXY === 'true',
    rateLimit: {
      windowMs: Number(env.MCP_RATE_LIMIT_WINDOW_MS || 60_000),
      unauthIpLimit: Number(env.MCP_RATE_LIMIT_UNAUTH_IP || 60),
      userLimit: Number(env.MCP_RATE_LIMIT_USER || 60),
      oauthClientLimit: Number(env.MCP_RATE_LIMIT_OAUTH_CLIENT || 120),
    },
  };
}
