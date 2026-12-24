import { createClient } from '@supabase/supabase-js';
import { expect, type Page } from '@playwright/test';
import { assertSafeTestEnvironment, ALLOWED_LOCAL_HOSTNAMES } from './safety';

export { assertSafeTestEnvironment, ALLOWED_LOCAL_HOSTNAMES };

// Enforce safety validation immediately upon module import
const resolvedSupabaseUrl = assertSafeTestEnvironment();

function requireEnvKey(value: string | undefined, message: string): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw new Error(message);
  }
  return trimmed;
}

export const SUPABASE_URL = resolvedSupabaseUrl;
export const SERVICE_ROLE_KEY = requireEnvKey(
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  '[E2E CONFIGURATION ERROR]: SUPABASE_SERVICE_ROLE_KEY is required for E2E tests but is missing or empty.'
);
export const ANON_KEY = requireEnvKey(
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim() ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  '[E2E CONFIGURATION ERROR]: NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY or NEXT_PUBLIC_SUPABASE_ANON_KEY is required for E2E tests but is missing or empty.'
);

export const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

/**
 * Retrieves explicitly configured Razorpay test credentials.
 * Throws a clear error if test credentials are not provided via environment variables.
 * Hardcoded credentials in source code are strictly removed.
 */
export function getRazorpayTestCredentials(): {
  keyId: string;
  keySecret: string;
  webhookSecret: string;
} {
  const keyId = process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

  if (!keyId || !keySecret || !webhookSecret) {
    throw new Error(
      '[E2E CONFIGURATION ERROR]: Razorpay test credentials are required for payment tests but not configured.\n' +
      'Please explicitly configure NEXT_PUBLIC_RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, and RAZORPAY_WEBHOOK_SECRET in your test environment.'
    );
  }

  return { keyId, keySecret, webhookSecret };
}

export interface TestUser {
  id: string;
  email: string;
  password: string;
  role: 'client' | 'freelancer';
  fullName: string;
}

/**
 * Creates a verified test user directly in verified local Supabase
 */
export async function createTestUser(role: 'client' | 'freelancer', prefix = 'user'): Promise<TestUser> {
  assertSafeTestEnvironment(SUPABASE_URL);

  const ts = Date.now() + Math.floor(Math.random() * 10000);
  const email = `${prefix}_${ts}@workspace.local`;
  const password = 'TestPassword123!';
  const fullName = role === 'client' ? `Client Test ${ts}` : `Freelancer Test ${ts}`;

  const { data, error } = await adminClient.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: {
      full_name: fullName,
      role,
    },
  });

  if (error || !data.user) {
    throw new Error(`Failed to create test user: ${error?.message}`);
  }

  const userId = data.user.id;

  // Ensure database profile is aligned
  await adminClient.from('profiles').update({
    full_name: fullName,
    can_hire: role === 'client',
    can_work: role === 'freelancer',
    active_mode: role,
    title: role === 'freelancer' ? 'Full Stack Engineer' : 'Product Director',
    hourly_rate: role === 'freelancer' ? 75 : null,
  }).eq('id', userId);

  return {
    id: userId,
    email,
    password,
    role,
    fullName,
  };
}

function assertWorkspaceLocalEmail(email: string, context: string): string {
  if (!email || typeof email !== 'string' || !email.trim()) {
    throw new Error(`[E2E SAFETY GUARD]: ${context} aborted: missing or invalid email address.`);
  }

  const normalizedEmail = email.trim().toLowerCase();
  const parts = normalizedEmail.split('@');
  if (parts.length !== 2 || !parts[0] || parts[1] !== 'workspace.local') {
    throw new Error(
      `[E2E SAFETY GUARD]: Refusing to delete non-test user "${email}". Exact "@workspace.local" domain required.`
    );
  }

  return normalizedEmail;
}

/**
 * Safely deletes a test user with strict fail-closed safety checks.
 *
 * Requirements:
 * 1. Verify local test environment again.
 * 2. Require a successful getUserById() response.
 * 3. Require an existing, valid user email.
 * 4. Require the exact @workspace.local domain.
 * 5. Abort deletion on lookup errors, missing records, missing email, or any unexpected result.
 * 6. Never delete an unknown user.
 */
export async function deleteTestUser(
  userId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any = adminClient
): Promise<void> {
  // 1. Verify local test environment again
  assertSafeTestEnvironment(SUPABASE_URL);

  if (!userId || typeof userId !== 'string' || !userId.trim()) {
    throw new Error('[E2E SAFETY GUARD]: User deletion aborted: missing or invalid userId.');
  }

  // 2. Require a successful getUserById() response
  const { data: userRecord, error: lookupError } = await client.auth.admin.getUserById(userId.trim());
  if (lookupError) {
    throw new Error(
      `[E2E SAFETY GUARD]: User deletion aborted: getUserById lookup failed for user "${userId}": ${lookupError.message}`
    );
  }

  if (!userRecord || !userRecord.user) {
    throw new Error(
      `[E2E SAFETY GUARD]: User deletion aborted: user record "${userId}" not found. Never delete an unknown user.`
    );
  }

  // 3. Require an existing, valid user email & 4. Require the exact @workspace.local domain
  assertWorkspaceLocalEmail(userRecord.user.email, 'User deletion');

  // 5. Delete test user only after all safety assertions pass
  const { error: deleteError } = await client.auth.admin.deleteUser(userId.trim());
  if (deleteError) {
    throw new Error(
      `[E2E SAFETY GUARD]: Failed to delete test user "${userId}": ${deleteError.message}`
    );
  }
}

/**
 * Safely deletes a test user unless they are referenced by immutable append-only
 * `payment_ledger` rows (which enforce ON DELETE RESTRICT + BEFORE DELETE trigger).
 */
export async function deleteTestUserIfNoLedger(
  userId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any = adminClient
): Promise<void> {
  if (!userId || typeof userId !== 'string' || !userId.trim()) return;
  const trimmedId = userId.trim();

  const { count, error: ledgerErr } = await client
    .from('payment_ledger')
    .select('id', { count: 'exact', head: true })
    .or(`from_user_id.eq.${trimmedId},to_user_id.eq.${trimmedId}`);

  if (!ledgerErr && (count ?? 0) > 0) {
    return;
  }

  const { data: userContracts } = await client
    .from('contracts')
    .select('id')
    .or(`client_id.eq.${trimmedId},freelancer_id.eq.${trimmedId}`);

  const contractIds = (userContracts ?? []).map((c: { id: string }) => c.id);
  if (contractIds.length > 0) {
    const { count: contractLedgerCount, error: contractLedgerErr } = await client
      .from('payment_ledger')
      .select('id', { count: 'exact', head: true })
      .in('contract_id', contractIds);

    if (!contractLedgerErr && (contractLedgerCount ?? 0) > 0) {
      return;
    }
  }

  await deleteTestUser(trimmedId, client);
}

/**
 * Safely locates a test user by exact @workspace.local email and deletes them via deleteTestUser().
 * No-ops if no matching user exists (e.g., if the test failed before signup submission).
 */
export async function deleteTestUserByEmail(
  email: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any = adminClient
): Promise<void> {
  assertSafeTestEnvironment(SUPABASE_URL);
  const normalizedEmail = assertWorkspaceLocalEmail(email, 'User lookup by email');

  const perPage = 200;
  let page = 1;

  while (true) {
    const { data, error } = await client.auth.admin.listUsers({ page, perPage });
    if (error) {
      throw new Error(
        `[E2E SAFETY GUARD]: User lookup by email failed for "${normalizedEmail}": ${error.message}`
      );
    }

    const users = data?.users ?? [];
    const matchedUser = users.find(
      (user: { id?: string; email?: string | null }) =>
        typeof user.email === 'string' && user.email.trim().toLowerCase() === normalizedEmail
    );

    if (matchedUser?.id) {
      await deleteTestUser(matchedUser.id, client);
      return;
    }

    if (users.length < perPage || !data?.nextPage) {
      return;
    }

    page += 1;
  }
}

/**
 * Fills a React-controlled input only after hydration/readiness and verifies
 * the input retains the expected value (preventing WebKit pre-hydration resets).
 */
export async function fillControlledInput(
  page: Page,
  selector: string,
  value: string
): Promise<void> {
  const input = page.locator(selector);
  await input.waitFor({ state: 'visible' });
  await expect(async () => {
    await input.fill(value);
    await expect(input).toHaveValue(value);
  }).toPass({ timeout: 10000 });
}

/**
 * Performs full UI login via the Workspace login screen
 */
export async function loginViaUI(page: Page, user: TestUser): Promise<void> {
  await page.context().clearCookies();
  await page.goto('/login', { waitUntil: 'load' });

  // Step 1: Email (retry inside toPass in case WebKit hydrates mid-fill or before submit handler attaches)
  await expect(async () => {
    await fillControlledInput(page, '#login-email', user.email);
    await page.click('button:has-text("Continue with Email")');
    await expect(page.locator('#login-password')).toBeVisible({ timeout: 2000 });
  }).toPass({ timeout: 15000 });

  // Step 2: Password
  await fillControlledInput(page, '#login-password', user.password);
  await page.click('button[type="submit"]:has-text("Log In")');

  // Verify navigation to dashboard
  const expectedPath = user.role === 'client' ? '/client' : '/freelancer';
  await page.waitForURL(new RegExp(expectedPath), { timeout: 15000 });
}
