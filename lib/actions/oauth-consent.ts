'use server';

import { createClient } from '@/lib/supabase/server';

const SAFE_AUTH_ID_REGEX = /^[a-zA-Z0-9_-]{8,128}$/;

export interface ConsentDecisionResult {
  success: boolean;
  redirectUrl?: string;
  error?: string;
  code?: 'INVALID_INPUT' | 'UNAUTHENTICATED' | 'OAUTH_ERROR';
}

async function handleConsentDecision(
  authorizationId: string,
  decision: 'approve' | 'deny'
): Promise<ConsentDecisionResult> {
  const cleanId = authorizationId?.trim() || '';
  if (!cleanId || !SAFE_AUTH_ID_REGEX.test(cleanId)) {
    return {
      success: false,
      error: 'Invalid or missing authorization request identifier.',
      code: 'INVALID_INPUT',
    };
  }

  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return {
      success: false,
      error: 'Authentication is required to complete this authorization request.',
      code: 'UNAUTHENTICATED',
    };
  }

  const result =
    decision === 'approve'
      ? await supabase.auth.oauth.approveAuthorization(cleanId, {
          skipBrowserRedirect: true,
        })
      : await supabase.auth.oauth.denyAuthorization(cleanId, {
          skipBrowserRedirect: true,
        });

  if (result.error || !result.data?.redirect_url) {
    return {
      success: false,
      error:
        result.error?.message ||
        'Authorization request is invalid or has expired.',
      code: 'OAUTH_ERROR',
    };
  }

  return {
    success: true,
    redirectUrl: result.data.redirect_url,
  };
}

export async function approveOAuthConsent(
  authorizationId: string
): Promise<ConsentDecisionResult> {
  return handleConsentDecision(authorizationId, 'approve');
}

export async function denyOAuthConsent(
  authorizationId: string
): Promise<ConsentDecisionResult> {
  return handleConsentDecision(authorizationId, 'deny');
}

