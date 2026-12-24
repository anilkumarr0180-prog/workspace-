import { test, expect } from '@playwright/test';
import {
  createTestUser,
  deleteTestUser,
  deleteTestUserByEmail,
  loginViaUI,
} from './helpers';

test.describe('Phase 3: Authentication and Role Isolation', () => {
  let clientUser: Awaited<ReturnType<typeof createTestUser>>;
  let freelancerUser: Awaited<ReturnType<typeof createTestUser>>;

  test.beforeAll(async () => {
    clientUser = await createTestUser('client', 'e2e_client');
    freelancerUser = await createTestUser('freelancer', 'e2e_freelancer');
  });

  test.afterAll(async () => {
    if (clientUser?.id) await deleteTestUser(clientUser.id);
    if (freelancerUser?.id) await deleteTestUser(freelancerUser.id);
  });

  test('3.1 Client registration via UI form', async ({ page }) => {
    const ts = Date.now();
    const testEmail = `reg_client_${ts}@workspace.local`;

    try {
      await page.goto('/signup/client', { waitUntil: 'load' });
      await expect(page.locator('h1')).toContainText('Sign up to hire talent');

      // Fill registration form and verify all controlled values survive React hydration before submit
      await page.locator('input#first_name').waitFor({ state: 'visible' });
      await expect(async () => {
        await page.locator('input#first_name').fill('John');
        await page.locator('input#last_name').fill('Doe');
        await page.locator('input#email').fill(testEmail);
        await page.locator('input#password').fill('TestPassword123!');
        await expect(page.locator('input#first_name')).toHaveValue('John');
        await expect(page.locator('input#last_name')).toHaveValue('Doe');
        await expect(page.locator('input#email')).toHaveValue(testEmail);
        await expect(page.locator('input#password')).toHaveValue('TestPassword123!');
      }).toPass({ timeout: 15000 });
      const termsCheckbox = page.locator('input[type="checkbox"][required]');
      await termsCheckbox.check();
      await expect(termsCheckbox).toBeChecked();

      // Submit form
      await page.click('button[type="submit"]');

      // Wait for either direct dashboard redirect or verification prompt
      await page.waitForFunction(
        () => window.location.pathname === '/client' || document.body.innerText.includes('Verify your email'),
        { timeout: 15000 }
      );
    } finally {
      await deleteTestUserByEmail(testEmail);
    }
  });

  test('3.2 Freelancer registration via UI form', async ({ page }) => {
    const ts = Date.now();
    const testEmail = `reg_free_${ts}@workspace.local`;

    try {
      await page.goto('/signup/freelancer', { waitUntil: 'load' });
      await expect(page.locator('h1')).toContainText('Sign up to find work');

      // Fill registration form and verify all controlled values survive React hydration before submit
      await page.locator('input#first_name').waitFor({ state: 'visible' });
      await expect(async () => {
        await page.locator('input#first_name').fill('Jane');
        await page.locator('input#last_name').fill('Smith');
        await page.locator('input#email').fill(testEmail);
        await page.locator('input#password').fill('TestPassword123!');
        await expect(page.locator('input#first_name')).toHaveValue('Jane');
        await expect(page.locator('input#last_name')).toHaveValue('Smith');
        await expect(page.locator('input#email')).toHaveValue(testEmail);
        await expect(page.locator('input#password')).toHaveValue('TestPassword123!');
      }).toPass({ timeout: 15000 });
      const termsCheckbox = page.locator('input[type="checkbox"][required]');
      await termsCheckbox.check();
      await expect(termsCheckbox).toBeChecked();

      // Submit form
      await page.click('button[type="submit"]');

      await page.waitForFunction(
        () => window.location.pathname === '/freelancer' || document.body.innerText.includes('Verify your email'),
        { timeout: 15000 }
      );
    } finally {
      await deleteTestUserByEmail(testEmail);
    }
  });

  test('3.3 Client login and dashboard access', async ({ page }) => {
    await loginViaUI(page, clientUser);
    expect(page.url()).toContain('/client');
    await expect(page.locator('body')).toContainText(/Active Jobs|Client Control Center|Post a Job/i);
  });

  test('3.4 Freelancer login and dashboard access', async ({ page }) => {
    await loginViaUI(page, freelancerUser);
    expect(page.url()).toContain('/freelancer');
    await expect(page.locator('body')).toContainText(/Find Work|My Proposals|Hourly Tracker/i);
  });

  test('3.5 Unauthorized visitor cannot view private dashboard data and is redirected to login', async ({ page }) => {
    // Fresh context without cookies
    await page.goto('/client');
    await page.waitForURL(/\/login/, { timeout: 10000 });
    await expect(page.locator('body')).toContainText(/Log in to Workspace/i);
  });

  test('3.6 Logout successfully clears session', async ({ page }) => {
    await loginViaUI(page, clientUser);
    expect(page.url()).toContain('/client');

    // Open user menu using title="Account profile & settings"
    const profileBtn = page.locator('button[title="Account profile & settings"]');
    await expect(profileBtn).toBeVisible({ timeout: 10000 });
    await profileBtn.click();

    const logoutBtn = page.locator('button:has-text("Log out")');
    await expect(logoutBtn).toBeVisible({ timeout: 5000 });
    await logoutBtn.click();

    await page.waitForURL(/\/login/, { timeout: 10000 });
  });
});
