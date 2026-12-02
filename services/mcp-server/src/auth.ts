import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';
import type { McpServerConfig } from './config.ts';

export interface AuthenticatedMcpContext {
  requestId: string;
  userId: string;
  email: string | null;
  clientId: string | null;
  supabase: SupabaseClient;
}

export type AuthResult =
  | { ok: true; context: AuthenticatedMcpContext }
  | { ok: false; status: 401; error: string; wwwAuthenticate: string };

export interface SupabaseAuthFactory {
  createUserScopedClient: (accessToken: string) => SupabaseClient;
}

interface JwtClaims {
  sub?: unknown;
  exp?: unknown;
  iss?: unknown;
  aud?: unknown;
  client_id?: unknown;
}

/**
 * Creates a strictly user-scoped Supabase client carrying the caller's Bearer JWT.
 * Never uses SUPABASE_SERVICE_ROLE_KEY so PostgreSQL RLS is always enforced.
 */
export function createUserScopedSupabaseClient(
  supabaseUrl: string,
  publishableKey: string,
  accessToken: string
): SupabaseClient {
  return createClient(supabaseUrl, publishableKey, {
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

function decodeJwtClaims(token: string): JwtClaims | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
    const parsed = JSON.parse(payloadJson);
    return parsed && typeof parsed === 'object' ? (parsed as JwtClaims) : null;
  } catch {
    return null;
  }
}

function validateJwtClaims(claims: JwtClaims, config: McpServerConfig): string | null {
  const nowSeconds = Math.floor(Date.now() / 1000);

  if (typeof claims.exp === 'number' && claims.exp <= nowSeconds) {
    return 'Access token has expired.';
  }

  if (typeof claims.iss === 'string') {
    const normalizedIss = claims.iss.replace(/\/+$/, '');
    if (normalizedIss !== config.expectedIssuer) {
      return 'Invalid token issuer.';
    }
  }

  if (config.expectedAudience) {
    const aud = claims.aud;
    const matches =
      typeof aud === 'string'
        ? aud === config.expectedAudience
        : Array.isArray(aud) && aud.includes(config.expectedAudience);
    if (!matches) {
      return 'Token audience does not match this MCP resource.';
    }
  }

  return null;
}

export function buildProtectedResourceMetadata(config: McpServerConfig) {
  return {
    resource: config.publicUrl,
    authorization_servers: [`${config.supabaseUrl}/auth/v1`],
    bearer_methods_supported: ['header'],
    scopes_supported: ['openid', 'profile', 'email'],
  };
}

export function buildWwwAuthenticateHeader(config: McpServerConfig, error?: string): string {
  const metadataUrl = `${config.publicUrl}/.well-known/oauth-protected-resource`;
  if (error) {
    return `Bearer resource_metadata="${metadataUrl}", error="invalid_token", error_description="${error.replace(/"/g, "'")}"`;
  }
  return `Bearer resource_metadata="${metadataUrl}"`;
}

/**
 * Validates the incoming Authorization Bearer token:
 * 1. Parses Bearer header.
 * 2. When token is a JWT, validates `exp`, `iss`, and `aud` (if configured).
 * 3. Calls `supabase.auth.getUser(token)` to verify signature and active user/session state.
 * 4. Returns a request-isolated, user-scoped Supabase client.
 */
export async function authenticateBearerRequest(
  authorizationHeader: string | undefined,
  config: McpServerConfig,
  factory?: SupabaseAuthFactory
): Promise<AuthResult> {
  const requestId = randomUUID();

  if (!authorizationHeader || !authorizationHeader.startsWith('Bearer ')) {
    return {
      ok: false,
      status: 401,
      error: 'Missing or invalid Authorization Bearer token.',
      wwwAuthenticate: buildWwwAuthenticateHeader(config),
    };
  }

  const accessToken = authorizationHeader.slice('Bearer '.length).trim();
  if (!accessToken) {
    return {
      ok: false,
      status: 401,
      error: 'Empty Bearer token.',
      wwwAuthenticate: buildWwwAuthenticateHeader(config, 'Empty Bearer token'),
    };
  }

  const claims = decodeJwtClaims(accessToken);
  if (claims) {
    const claimError = validateJwtClaims(claims, config);
    if (claimError) {
      return {
        ok: false,
        status: 401,
        error: claimError,
        wwwAuthenticate: buildWwwAuthenticateHeader(config, claimError),
      };
    }
  }

  const supabase = factory
    ? factory.createUserScopedClient(accessToken)
    : createUserScopedSupabaseClient(
        config.supabaseUrl,
        config.supabasePublishableKey,
        accessToken
      );

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser(accessToken);

  if (authError || !user) {
    return {
      ok: false,
      status: 401,
      error: authError?.message || 'Invalid or expired access token.',
      wwwAuthenticate: buildWwwAuthenticateHeader(
        config,
        authError?.message || 'Invalid or expired access token'
      ),
    };
  }

  return {
    ok: true,
    context: {
      requestId,
      userId: user.id,
      email: user.email ?? null,
      clientId: typeof claims?.client_id === 'string' ? claims.client_id : null,
      supabase,
    },
  };
}
