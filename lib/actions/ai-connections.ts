'use server';

import { createClient } from '@/lib/supabase/server';
import {
  WORKSPACE_READ_ONLY_TOOLS,
  resolveMcpEndpoint,
  isChatGptOAuthClient,
  isClaudeOAuthClient,
  type AiConnectionsState,
  type VerifiedOAuthGrant,
} from '@/lib/mcp/ai-connections-helpers';

export async function getAiConnectionsState(): Promise<AiConnectionsState> {
  const mcpEndpoint = resolveMcpEndpoint();
  const supabase = await createClient();

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return {
      authenticated: false,
      mcpEndpoint,
      chatgptStatus: 'not_connected',
      chatgptGrant: null,
      claudeStatus: 'not_connected',
      claudeGrant: null,
      otherGrants: [],
      tools: WORKSPACE_READ_ONLY_TOOLS,
      errorMessage: null,
    };
  }

  try {
    const { data: grants, error: grantsError } =
      await supabase.auth.oauth.listGrants();

    if (grantsError) {
      return {
        authenticated: true,
        mcpEndpoint,
        chatgptStatus: 'error',
        chatgptGrant: null,
        claudeStatus: 'error',
        claudeGrant: null,
        otherGrants: [],
        tools: WORKSPACE_READ_ONLY_TOOLS,
        errorMessage:
          grantsError.message ||
          'Unable to verify OAuth connection status with Supabase Auth.',
      };
    }

    const mappedGrants: VerifiedOAuthGrant[] = (grants || []).map((g) => ({
      clientId: g.client?.id || '',
      clientName: g.client?.name || 'Connected OAuth Application',
      clientUri: g.client?.uri ?? null,
      scopes: Array.isArray(g.scopes) ? g.scopes : [],
      grantedAt: g.granted_at,
    }));

    const chatgptGrant =
      mappedGrants.find((g) =>
        isChatGptOAuthClient({ name: g.clientName, uri: g.clientUri })
      ) || null;

    const claudeGrant =
      mappedGrants.find((g) =>
        isClaudeOAuthClient({ name: g.clientName, uri: g.clientUri })
      ) || null;

    const otherGrants = mappedGrants.filter(
      (g) => g !== chatgptGrant && g !== claudeGrant
    );

    return {
      authenticated: true,
      mcpEndpoint,
      chatgptStatus: chatgptGrant ? 'connected' : 'not_connected',
      chatgptGrant,
      claudeStatus: claudeGrant ? 'connected' : 'not_connected',
      claudeGrant,
      otherGrants,
      tools: WORKSPACE_READ_ONLY_TOOLS,
      errorMessage: null,
    };
  } catch (err: unknown) {
    return {
      authenticated: true,
      mcpEndpoint,
      chatgptStatus: 'error',
      chatgptGrant: null,
      claudeStatus: 'error',
      claudeGrant: null,
      otherGrants: [],
      tools: WORKSPACE_READ_ONLY_TOOLS,
      errorMessage:
        err instanceof Error
          ? err.message
          : 'Unexpected error verifying OAuth connections.',
    };
  }
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function revokeAiConnectionGrant(
  clientId: string
): Promise<{ success: boolean; error?: string }> {
  const cleanId = clientId?.trim() || '';
  if (!UUID_REGEX.test(cleanId)) {
    return { success: false, error: 'Invalid OAuth client identifier.' };
  }

  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return {
      success: false,
      error: 'Authentication is required to disconnect an AI integration.',
    };
  }

  const { error } = await supabase.auth.oauth.revokeGrant({
    clientId: cleanId,
  });

  if (error) {
    return {
      success: false,
      error: error.message || 'Could not revoke OAuth access.',
    };
  }

  // Record revocation timestamp so already-issued stateless OAuth JWTs
  // are rejected immediately by /mcp until the user re-authorizes.
  await supabase.from('mcp_grant_revocations').upsert(
    {
      user_id: user.id,
      client_id: cleanId,
      revoked_at: new Date().toISOString(),
    },
    { onConflict: 'user_id,client_id' }
  );

  return { success: true };
}
