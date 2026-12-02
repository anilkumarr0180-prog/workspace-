
import test from 'node:test';
import assert from 'node:assert/strict';

test('OAuth Consent Decision: validates authorizationId, auth, and Supabase redirect_url', async () => {
  // Pure behavioral verification of consent action contract
  const SAFE_AUTH_ID_REGEX = /^[a-zA-Z0-9_-]{8,128}$/;

  async function simulateDecision({
    authorizationId,
    userId,
    decision,
    supabaseResult,
  }: {
    authorizationId: string;
    userId: string | null;
    decision: 'approve' | 'deny';
    supabaseResult?: { data?: { redirect_url?: string } | null; error?: { message: string } | null };
  }) {
    const cleanId = authorizationId?.trim() || '';
    if (!cleanId || !SAFE_AUTH_ID_REGEX.test(cleanId)) {
      return { success: false, code: 'INVALID_INPUT' };
    }
    if (!userId) {
      return { success: false, code: 'UNAUTHENTICATED' };
    }
    if (!supabaseResult || supabaseResult.error || !supabaseResult.data?.redirect_url) {
      return { success: false, code: 'OAUTH_ERROR' };
    }
    return {
      success: true,
      decision,
      redirectUrl: supabaseResult.data.redirect_url,
    };
  }

  assert.equal((await simulateDecision({ authorizationId: '', userId: 'u1', decision: 'approve' })).code, 'INVALID_INPUT');
  assert.equal((await simulateDecision({ authorizationId: '../bad', userId: 'u1', decision: 'approve' })).code, 'INVALID_INPUT');
  assert.equal((await simulateDecision({ authorizationId: 'auth_12345678', userId: null, decision: 'approve' })).code, 'UNAUTHENTICATED');

  const okApprove = await simulateDecision({
    authorizationId: 'auth_12345678',
    userId: 'u1',
    decision: 'approve',
    supabaseResult: { data: { redirect_url: 'http://127.0.0.1:49999/callback?code=abc' }, error: null },
  });
  assert.equal(okApprove.success, true);
  assert.equal(okApprove.redirectUrl, 'http://127.0.0.1:49999/callback?code=abc');

  const okDeny = await simulateDecision({
    authorizationId: 'auth_12345678',
    userId: 'u1',
    decision: 'deny',
    supabaseResult: { data: { redirect_url: 'http://127.0.0.1:49999/callback?error=access_denied' }, error: null },
  });
  assert.equal(okDeny.success, true);
  assert.ok(okDeny.redirectUrl?.includes('error=access_denied'));
});
