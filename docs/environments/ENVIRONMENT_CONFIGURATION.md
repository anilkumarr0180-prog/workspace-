# Environment Configuration

This guide explains how **Workspace** separates configuration across **Local**, **Staging**, **Vercel Preview**, and **Vercel Production** environments, which Supabase project each environment uses, and how to handle secrets safely.

> **Security Rule:** Never copy real API keys, passwords, tokens, or `SUPABASE_SERVICE_ROLE_KEY` into documentation, screenshots, or Git commits. Always use placeholders like `<your-secret-here>`.

---

## 1. Environments Overview

| Environment | Where It Runs | Supabase Project Used | Payment Mode | Email Provider |
| :--- | :--- | :--- | :--- | :--- |
| **Local** | Developer machine (`npm run dev` or Docker Compose) | Local Supabase CLI (`http://127.0.0.1:54321` / `kong:8000`) | Test mode (`rzp_test_`, `pk_test_`) or simulated | `mailpit` (`127.0.0.1:54325` / `host.docker.internal:54325`) |
| **Staging** | Dedicated Docker host (see [Staging Setup](../operations/STAGING_ENVIRONMENT_SETUP.md)) | Dedicated Staging Supabase Cloud project (`https://<staging-project-ref>.supabase.co`) | Test mode (`ENABLE_SIMULATED_PAYMENTS=false`) | `smtp` (staging SMTP provider) |
| **Vercel Preview** | Vercel cloud (PR branches) | Dedicated Staging/Preview Supabase Cloud project (**Not verified** in Vercel dashboard from repo) | Test mode (`pk_test_`, `rzp_test_`) | `smtp` or `resend` (**Not verified** in Vercel dashboard) |
| **Vercel Production** | Vercel cloud (`main` branch) | Dedicated Production Supabase Cloud project (**Not verified** in Vercel dashboard) | Live mode (`pk_live_`, `rzp_live_`) when live | `smtp` or `resend` (**Not verified** in Vercel dashboard) |

---

## 2. How Environment Variables Are Separated

Workspace separates variables in two ways:

### A. Browser-Safe (`NEXT_PUBLIC_*`) vs. Server-Only Variables
- **`NEXT_PUBLIC_*` variables** are bundled into client-side JavaScript during `next build` (and passed as Docker `build.args` in `docker-compose.yml`). **Only** public values belong here:
  - `NEXT_PUBLIC_SUPABASE_URL`
  - `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` (or legacy `NEXT_PUBLIC_SUPABASE_ANON_KEY`)
  - `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`
  - `NEXT_PUBLIC_RAZORPAY_KEY_ID`
  - `NEXT_PUBLIC_ENABLE_SIMULATED_PAYMENTS`, `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_SITE_URL` (where configured)
- **Server-only variables** have **no** `NEXT_PUBLIC_` prefix and are never sent to the browser:
  - `SUPABASE_SERVICE_ROLE_KEY`
  - `INTERNAL_SERVICE_SECRET`
  - `CRON_SECRET`
  - `ADMIN_HEALTH_SECRET`
  - `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`
  - `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` (`RAZORPAY_ENVIRONMENT`, `RAZORPAY_CURRENCY`)
  - `EMAIL_PROVIDER` (`smtp` | `mailpit` | `resend` | `test`), `SMTP_USER`, `SMTP_PASS`, `RESEND_API_KEY`
  - `MCP_CONFIRMATION_SECRET` (for `workspace-mcp`)

### B. Per-Environment Files & Precedence
- **Templates in Git**:
  - [.env.example](../../.env.example) — template for local `.env.local`
  - [.env.staging.example](../../.env.staging.example) — template for `.env.staging`
- **Ignored Secret Files (`.gitignore` excludes `.env*` except `!.env.example`)**:
  - `.env.local` — local Next.js development and local Docker Compose (`--env-file .env.local`).
  - `.env.staging` — staging Docker Compose host (`--env-file .env.staging`).
  - **Vercel Dashboard** — Preview and Production variables are configured per-environment in **Vercel -> Project Settings -> Environment Variables**.

### C. Microservice URLs (`*_SERVICE_URL`)
- **Docker Compose**: `docker-compose.yml` wires `PROFILES_SERVICE_URL=http://workspace-profiles:4001`, `JOBS_SERVICE_URL=http://workspace-jobs:4002`, etc.
- **Vercel / `npm run dev`**: Leave all `*_SERVICE_URL` variables **unset** so Next.js uses its in-process `lib/` fallbacks.

---

## 3. Supabase Project Separation

Never share one Supabase project across Local, Staging, and Production:

1. **Local**: Managed by `supabase start` using [supabase/config.toml](../../supabase/config.toml). Safe for experimentation and E2E tests (Playwright E2E tests are strictly prohibited from targeting `*.supabase.co`).
2. **Staging / Preview**: A separate Supabase Cloud project for testing migrations (`supabase db push --dry-run` -> `supabase db push`) and PR previews without touching real user data.
3. **Production**: An isolated Supabase Cloud project with strict access control and backups.

> **Important:** `supabase/.temp/` stores the last linked project reference locally. Always run `supabase projects list` before running `supabase db push` so you never push staging migrations to production by mistake.

---

## 4. Safe Placeholder Configuration Example

```env
# Public Supabase (safe for browser)
NEXT_PUBLIC_SUPABASE_URL=https://<project-ref>.supabase.co
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=<supabase-publishable-key>

# Server-side Supabase (NEVER expose with NEXT_PUBLIC_)
SUPABASE_INTERNAL_URL=https://<project-ref>.supabase.co
SUPABASE_SERVICE_ROLE_KEY=<supabase-service-role-key>

# Internal & Operational Secrets (generate with: openssl rand -hex 32)
INTERNAL_SERVICE_SECRET=<32-byte-hex-secret>
CRON_SECRET=<32-byte-hex-secret>
ADMIN_HEALTH_SECRET=<32-byte-hex-secret>

# Payments (use test keys in local/staging/preview; live keys only in production)
RAZORPAY_ENVIRONMENT=test
NEXT_PUBLIC_RAZORPAY_KEY_ID=rzp_test_<key-id>
RAZORPAY_KEY_SECRET=<razorpay-secret>
RAZORPAY_WEBHOOK_SECRET=<razorpay-webhook-secret>
NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_<stripe-publishable>
STRIPE_SECRET_KEY=sk_test_<stripe-secret>
STRIPE_WEBHOOK_SECRET=whsec_<stripe-webhook-secret>
```

---

## 5. Safe Handling Rules

1. **Least Privilege in Containers**: Only `workspace-web`, `workspace-billing`, `workspace-messaging`, `workspace-notifications`, `workspace-email-worker`, and optionally `workspace-mcp` receive `SUPABASE_SERVICE_ROLE_KEY`. Services like `workspace-profiles` and `workspace-time-tracking` run strictly with user-scoped RLS.
2. **Independent Secrets**: Never reuse `CRON_SECRET` as `ADMIN_HEALTH_SECRET` or `INTERNAL_SERVICE_SECRET`. Generate each with `openssl rand -hex 32`.
3. **Never Commit `.env*`**: Always verify `git status` before committing.
4. **Rotate Immediately on Exposure**: If a key is ever pasted into chat, logs, or a commit, rotate it in the Supabase/Stripe/Razorpay/Vercel dashboard immediately.
