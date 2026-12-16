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

export type AuthFailureReason =
  | 'missing_bearer_header'
  | 'empty_bearer_token'
  | 'token_expired'
  | 'invalid_issuer'
  | 'invalid_audience'
  | 'supabase_user_verification_failed'
  | 'grant_revoked';

export type AuthResult =
  | { ok: true; context: AuthenticatedMcpContext }
  | {
      ok: false;
      status: 401;
      error: string;
      reason: AuthFailureReason;
      wwwAuthenticate: string;
    };

export interface SupabaseAuthFactory {
  createUserScopedClient: (accessToken: string) => SupabaseClient;
}

interface JwtClaims {
  sub?: unknown;
  iat?: unknown;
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

function validateJwtClaims(
  claims: JwtClaims,
  config: McpServerConfig
): { error: string; reason: AuthFailureReason } | null {
  const nowSeconds = Math.floor(Date.now() / 1000);

  if (typeof claims.exp === 'number' && claims.exp <= nowSeconds) {
    return { error: 'Access token has expired.', reason: 'token_expired' };
  }

  if (config.expectedIssuer) {
    if (typeof claims.iss !== 'string' || claims.iss.trim() === '') {
      return { error: 'Missing or invalid token issuer.', reason: 'invalid_issuer' };
    }
    const normalizedIss = claims.iss.trim().replace(/\/+$/, '');
    if (normalizedIss !== config.expectedIssuer) {
      return { error: 'Invalid token issuer.', reason: 'invalid_issuer' };
    }
  }

  if (config.expectedAudience) {
    const aud = claims.aud;
    const matches =
      typeof aud === 'string'
        ? aud === config.expectedAudience
        : Array.isArray(aud) && aud.includes(config.expectedAudience);
    if (!matches) {
      return {
        error: 'Token audience does not match this MCP resource.',
        reason: 'invalid_audience',
      };
    }
  }

  return null;
}

export function buildProtectedResourceMetadata(config: McpServerConfig) {
  return {
    resource: config.publicUrl,
    authorization_servers: [`${config.supabaseUrl}/auth/v1`],
    bearer_methods_supported: ['header'],
    scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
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

  const bearerMatch = authorizationHeader?.match(/^Bearer\s+(.*)$/i);
  if (!bearerMatch) {
    return {
      ok: false,
      status: 401,
      error: 'Missing or invalid Authorization Bearer token.',
      reason: 'missing_bearer_header',
      wwwAuthenticate: buildWwwAuthenticateHeader(config),
    };
  }

  const accessToken = bearerMatch[1].trim();
  if (!accessToken) {
    return {
      ok: false,
      status: 401,
      error: 'Empty Bearer token.',
      reason: 'empty_bearer_token',
      wwwAuthenticate: buildWwwAuthenticateHeader(config, 'Empty Bearer token'),
    };
  }

  const claims = decodeJwtClaims(accessToken);
  if (claims) {
    const claimFailure = validateJwtClaims(claims, config);
    if (claimFailure) {
      return {
        ok: false,
        status: 401,
        error: claimFailure.error,
        reason: claimFailure.reason,
        wwwAuthenticate: buildWwwAuthenticateHeader(config, claimFailure.error),
      };
    }
  }

  const supabase = factory
    ? factory.createUserScopedClient(accessToken)
    : createUserScopedSupabaseClient(
        config.supabaseInternalUrl || config.supabaseUrl,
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
      reason: 'supabase_user_verification_failed',
      wwwAuthenticate: buildWwwAuthenticateHeader(
        config,
        authError?.message || 'Invalid or expired access token'
      ),
    };
  }

  const clientId = typeof claims?.client_id === 'string' ? claims.client_id : null;

  if (clientId && typeof (supabase as { from?: unknown }).from === 'function') {
    const { data: revocation, error: revocationError } = await supabase
      .from('mcp_grant_revocations')
      .select('revoked_at')
      .eq('user_id', user.id)
      .eq('client_id', clientId)
      .maybeSingle();

    if (!revocationError && revocation?.revoked_at) {
      const revokedAtSeconds = Math.floor(
        new Date(revocation.revoked_at).getTime() / 1000
      );
      const issuedAtSeconds = typeof claims?.iat === 'number' ? claims.iat : 0;
      if (issuedAtSeconds <= revokedAtSeconds) {
        return {
          ok: false,
          status: 401,
          error: 'OAuth access for this application has been revoked.',
          reason: 'grant_revoked',
          wwwAuthenticate: buildWwwAuthenticateHeader(
            config,
            'OAuth access for this application has been revoked'
          ),
        };
      }
    }
  }

  return {
    ok: true,
    context: {
      requestId,
      userId: user.id,
      email: user.email ?? null,
      clientId,
      supabase,
    },
  };
}
