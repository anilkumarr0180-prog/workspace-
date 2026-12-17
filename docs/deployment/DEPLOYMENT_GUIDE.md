# Deployment Guide

This guide explains how **Workspace** is deployed from GitHub to **Vercel** and **Supabase**, how Preview and Production environments behave, and how to verify or roll back a release safely.

> **Important Architectural Distinction:**
> **Vercel hosts the Next.js application (`workspace-web`) only.** Vercel does **not** host the 10 local Docker Compose microservices (`workspace-profiles`, `workspace-jobs`, `workspace-proposals`, `workspace-contracts`, `workspace-messaging`, `workspace-time-tracking`, `workspace-billing`, `workspace-notifications`, `workspace-email-worker`, or `workspace-mcp`).
> On Vercel, `*_SERVICE_URL` environment variables are left unset so Next.js automatically runs domain logic **in-process** via `lib/`.

---

## 1. GitHub, Vercel, and Supabase Deployment Architecture

```mermaid
flowchart LR
    Dev["Developer Workstation"] -->|git push| GitHub["GitHub Repository"]
    GitHub -->|PR Branch| Preview["Vercel Preview Deployment"]
    GitHub -->|main Branch| Prod["Vercel Production Deployment"]

    Preview -->|HTTPS + RLS| SupaStage["Supabase Staging / Preview Project (Not verified)"]
    Prod -->|HTTPS + RLS| SupaProd["Supabase Production Project"]
    Prod -->|Daily Cron 04:00 UTC| EmailAPI["/api/email/process"]
```

- **GitHub**: Source of truth for application code and `supabase/migrations/`. *(Note: No `.github/workflows/` CI/CD pipeline is currently configured in this repository — **Not verified**).*
- **Vercel**: Automatically builds and serves the Next.js 16 application (`next build`) and executes the scheduled cron job defined in [vercel.json](../../vercel.json):
  ```json
  {
    "$schema": "https://openapi.vercel.sh/vercel.json",
    "crons": [
      {
        "path": "/api/email/process",
        "schedule": "0 4 * * *"
      }
    ]
  }
  ```
- **Supabase Cloud**: Hosts PostgreSQL 17, Supabase Auth, Realtime, Storage (`avatars`, `workspace-message-attachments`, `work-diary-screenshots`), and optional `pg_cron` / `pg_net` database jobs.

---

## 2. Development-to-Production Workflow

1. **Local Development**:
   - Develop and test against local Supabase (`supabase start`) and `npm run dev` (or full Docker Compose).
   - Run quality checks locally before pushing:
     ```bash
     npm run lint
     npm run type-check
     ```
2. **Database Migrations (If Schema Changed)**:
   - New SQL files go in `supabase/migrations/` in chronological order.
   - Always test migrations locally first and run `supabase db push --dry-run` against the target Supabase project before applying.
3. **Pull Request -> Vercel Preview**:
   - Push a feature branch to GitHub and open a Pull Request.
   - Vercel creates an isolated **Preview** deployment with a unique URL.
4. **Merge to `main` -> Vercel Production**:
   - Merging the Pull Request into `main` triggers a **Production** build and deployment on Vercel.

---

## 3. Preview vs. Production Deployment Behavior

| Behavior | Vercel Preview (PR Branches) | Vercel Production (`main` Branch) |
| :--- | :--- | :--- |
| **Trigger** | Push to any non-production branch / PR | Push or merge to `main` |
| **Microservice URLs** | Unset (uses in-process `lib/` fallbacks) | Unset (uses in-process `lib/` fallbacks) |
| **Payment Gateways** | Should use **Test Mode** keys (`pk_test_`, `rzp_test_`) | Live keys (`pk_live_`, `rzp_live_`) when ready for production |
| **Vercel Cron (`/api/email/process`)** | Vercel Cron runs on **Production** deployments only | Runs daily at `04:00 UTC` (`0 4 * * *`) using `CRON_SECRET` |
| **Supabase Project** | Should point to a dedicated **Staging/Preview** Supabase project (exact Vercel project binding is **Not verified**) | Points to the **Production** Supabase project |

### Vercel Environment Variable Guidance
- **Leave unset on Vercel**: All `*_SERVICE_URL` variables (`PROFILES_SERVICE_URL`, `BILLING_SERVICE_URL`, etc.) and `EMAIL_WORKER_MANAGED` so Next.js uses in-process `lib/` fallbacks and `/api/email/process` runs when triggered by Vercel Cron.
- **Configure per environment (Preview vs. Production)**: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `CRON_SECRET`, `ADMIN_HEALTH_SECRET`, payment keys (`STRIPE_*`, `RAZORPAY_*`), and email provider settings (`EMAIL_PROVIDER`, `SMTP_*` / `RESEND_API_KEY`). See [Environment Configuration](../environments/ENVIRONMENT_CONFIGURATION.md).
- **Dashboard state**: Actual Vercel environment variables and Git/Vercel integration settings are **Not verified** from repository files alone.

### Plan Limitations (Vercel Hobby & Supabase Free)
- **Vercel Hobby**:
  - `app/api/email/process/route.ts` sets `maxDuration = 60` (matching Vercel Hobby's 60s function limit) with a `45000ms` internal batch time budget.
  - [vercel.json](../../vercel.json) runs `/api/email/process` once per day (`0 4 * * *`), matching Hobby's once-daily cron frequency.
  - Your active Vercel plan tier is **Not verified**.
- **Supabase Free**:
  - Point-in-Time Recovery (PITR), automated daily backups (Pro+), Storage image transformations, and MFA require paid Supabase plans (as noted in [supabase/config.toml](../../supabase/config.toml)).
  - Your active Supabase plan tier and backup settings are **Not verified**.

---

## 4. Deploying Changes Through Git

1. Confirm `.env.local` and secrets are **not** staged (`.gitignore` excludes `.env*` except `.env.example`):
   ```bash
   git status
   ```
2. Commit and push your branch:
   ```bash
   git checkout -b feat/your-change
   git add <files>
   git commit -m "feat: describe your change"
   git push -u origin feat/your-change
   ```
3. Open a Pull Request on GitHub, review the Vercel Preview deployment, and merge to `main` when verified.

> **Note on Containerized Microservices Deployment:** If you ever deploy the 11-container Docker Compose stack to a dedicated container host (separate from Vercel), follow [Staging Environment Setup](../operations/STAGING_ENVIRONMENT_SETUP.md) and use `docker compose --env-file .env.staging -f docker-compose.yml -f docker-compose.prod.yml up -d --build`.

---

## 5. Verifying a Deployment

After Vercel marks a deployment as **Ready**, run these non-destructive checks:

1. **Public Health Check**:
   ```bash
   curl -i https://<your-deployment-domain>/api/health
   ```
   Expected: HTTP `200` with `{"status":"ok","service":"marketplace-api",...}`.

2. **Authenticated Admin Health Check** (requires `ADMIN_HEALTH_SECRET`):
   ```bash
   curl -s -H "Authorization: Bearer <ADMIN_HEALTH_SECRET>" https://<your-deployment-domain>/api/admin/health
   ```
   Expected: HTTP `200` confirming database connectivity (`jobs`, `proposals`) and SMTP status without exposing secrets.

3. **Core User Flows**:
   - Load `/login` and sign in as both a client and freelancer test user.
   - Verify `/client`, `/freelancer`, `/jobs`, and `/messages` load without console or redirect errors.
   - Verify Supabase Storage images (`avatars`) render properly.

---

## 6. Rollback Procedures

### Application Rollback (Vercel)
If a Production deployment introduces a bug:
1. Open the **Vercel Dashboard** -> **Project** -> **Deployments**.
2. Locate the last known-good Production deployment.
3. Click the **⋯** menu -> **Instant Rollback** (or **Promote to Production**).
   - Traffic switches back immediately without waiting for a new build.
4. Follow up in Git by reverting the offending commit (`git revert <commit-sha>`) so `main` stays consistent.

### Database Rollback Warning
- Supabase CLI migrations (`supabase db push`) are **forward-only**—there is no automatic `down` migration.
- Always design schema changes to be **backward-compatible** (additive columns/tables) so an application rollback works cleanly against the updated schema.
- If destructive data corruption occurs, follow [Database Backup & Recovery](../operations/DATABASE_BACKUP_AND_RECOVERY.md).

---

## 7. Deployment Security Precautions

- Confirm `git status` shows no `.env*` files before pushing; never reuse local or production live keys in Preview.
- Update **Supabase Dashboard -> Authentication -> URL Configuration** (`Site URL` and redirect URLs) to match your deployed HTTPS domain.
- Ensure Stripe and Razorpay webhook endpoints point to `https://<your-domain>/api/webhooks/stripe` and `/api/webhooks/razorpay` with matching environment-specific webhook secrets.
- Review the full [Security Guidelines](../security/SECURITY_GUIDELINES.md) before promoting a release to Production.
