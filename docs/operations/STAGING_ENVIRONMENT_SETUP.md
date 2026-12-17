# Workspace — Staging Environment Setup & Readiness Guide

> **Scope:** Staging preparation for Next.js 16 (`workspace-web`) + 10 Dockerized Node.js 24 microservices + Supabase Cloud/Staging PostgreSQL 17.
> **Rule:** Never reuse local `.env.local` credentials or live production payment keys in staging.

---

## 1. Supabase Staging Project Setup

- **Current Linked Project Check**: `supabase/.temp/project-ref` and `linked-project.json` exist locally (from prior CLI linking); verify with `supabase projects list` and `supabase link --project-ref <staging-project-ref>` that you are explicitly targeting a **dedicated staging Supabase project**, not production or local.
- **PostgreSQL Compatibility**: [supabase/config.toml](file:///Users/apple/Desktop/workspace/supabase/config.toml#L43) pins `major_version = 17`. Ensure the staging Supabase project runs PostgreSQL 17.
- **Required Staging URL & Keys**:
  - `NEXT_PUBLIC_SUPABASE_URL` (`https://<staging-project-ref>.supabase.co`)
  - `SUPABASE_INTERNAL_URL` (same HTTPS URL for external Supabase Cloud, or `http://kong:8000` if self-hosting Supabase on the same Docker network)
  - `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` and `NEXT_PUBLIC_SUPABASE_ANON_KEY`
  - `SUPABASE_SERVICE_ROLE_KEY` (server-side only; never exposed to browser)
- **Applying the 51 Migrations**:
  ```bash
  supabase link --project-ref <staging-project-ref>
  supabase db push --dry-run
  supabase db push
  ```
- **Vault Secrets, `pg_cron`, and `pg_net`**:
  - Migration `20261103000003_supabase_cron_email_worker.sql` uses `pg_cron` + `pg_net` with Supabase Vault secrets:
    - `app_worker_url`: `https://<staging-web-domain>/api/email/process`
    - `app_cron_secret`: must match staging `CRON_SECRET`
  - Note: When `EMAIL_WORKER_MANAGED=true` is set on Docker `workspace-web`, `workspace-email-worker` drains `email_outbox` every 5s and `/api/email/process` returns `200 skipped: true` after `CRON_SECRET` validation.
- **Auth Redirect & Site URLs**:
  - In Staging Supabase Dashboard -> Authentication -> URL Configuration, set `Site URL` to `https://<staging-web-domain>` and add redirect URLs for `https://<staging-web-domain>/**`.

---

## 2. Environment Configuration & Per-Service Matrix

Use [.env.staging.example](file:///Users/apple/Desktop/workspace/.env.staging.example) as the template for `.env.staging`.

| Service | Required Secret / Privileged Env Vars | Public / Shared Env Vars |
| :--- | :--- | :--- |
| `workspace-web` | `SUPABASE_SERVICE_ROLE_KEY` (fallback/storage), `INTERNAL_SERVICE_SECRET`, `CRON_SECRET`, `ADMIN_HEALTH_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`, `NEXT_PUBLIC_RAZORPAY_KEY_ID`, `EMAIL_WORKER_MANAGED=true` |
| `workspace-mcp` | `SUPABASE_SERVICE_ROLE_KEY` (optional) | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `MCP_PUBLIC_URL`, `MCP_ALLOWED_HOSTS`, `MCP_ALLOWED_ORIGINS`, `MCP_EXPECTED_ISSUER` |
| `workspace-profiles` | None (RLS only) | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_INTERNAL_URL` |
| `workspace-jobs` | `INTERNAL_SERVICE_SECRET` | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_INTERNAL_URL`, `NOTIFICATIONS_SERVICE_URL` |
| `workspace-proposals` | `INTERNAL_SERVICE_SECRET` | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_INTERNAL_URL`, `NOTIFICATIONS_SERVICE_URL` |
| `workspace-contracts` | `INTERNAL_SERVICE_SECRET` | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_INTERNAL_URL`, `NOTIFICATIONS_SERVICE_URL`, `MESSAGING_SERVICE_URL` |
| `workspace-messaging` | `SUPABASE_SERVICE_ROLE_KEY`, `INTERNAL_SERVICE_SECRET`, `SMTP_*` | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_INTERNAL_URL`, `NOTIFICATIONS_SERVICE_URL`, `PROPOSALS_SERVICE_URL` |
| `workspace-time-tracking` | None (RLS only) | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_INTERNAL_URL` |
| `workspace-billing` | `SUPABASE_SERVICE_ROLE_KEY`, `INTERNAL_SERVICE_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `NEXT_PUBLIC_RAZORPAY_KEY_ID`, `ENABLE_SIMULATED_PAYMENTS=false` |
| `workspace-notifications` | `SUPABASE_SERVICE_ROLE_KEY`, `INTERNAL_SERVICE_SECRET` | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_INTERNAL_URL` |
| `workspace-email-worker` | `SUPABASE_SERVICE_ROLE_KEY`, `SMTP_USER`, `SMTP_PASS` | `SUPABASE_INTERNAL_URL`, `EMAIL_PROVIDER`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM` |

- **Verified `NEXT_PUBLIC_*` Safety**: Only public URLs, publishable/anon keys, `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`, `NEXT_PUBLIC_RAZORPAY_KEY_ID`, and `NEXT_PUBLIC_ENABLE_SIMULATED_PAYMENTS` use the `NEXT_PUBLIC_` prefix.

---

## 3. Secret Preparation (Manual Operator Checklist)

Generate fresh, staging-only credentials on the operator workstation/secrets manager (never commit or print values):

1. **Internal & Cron Secrets** (`INTERNAL_SERVICE_SECRET`, `CRON_SECRET`, `ADMIN_HEALTH_SECRET`):
   ```bash
   openssl rand -hex 32
   ```
2. **Supabase Staging Credentials**: Obtain `URL`, `publishable/anon` key, and `service_role` key from Staging Supabase Dashboard -> Settings -> API.
3. **Stripe Staging (Test Mode)**: Obtain `pk_test_*` and `sk_test_*` from Stripe Dashboard (Test Mode) and create a staging webhook endpoint (`https://<staging-web-domain>/api/webhooks/stripe`) to obtain `whsec_*`.
4. **Razorpay Staging (Test Mode)**: Obtain `rzp_test_*` key ID & secret from Razorpay Dashboard (Test Mode) and configure a staging webhook (`https://<staging-web-domain>/api/webhooks/razorpay`) for `RAZORPAY_WEBHOOK_SECRET`.
5. **SMTP Staging Credentials**: Provision a staging-only SMTP user/password (e.g., Mailtrap, Resend SMTP, or SES sandbox) for `SMTP_USER` / `SMTP_PASS`.

---

## 4. Docker Image Digest Pinning Strategy

All **11 Dockerfiles** currently use `FROM node:24-bookworm-slim`:
- [Dockerfile](file:///Users/apple/Desktop/workspace/Dockerfile) (3 stages: `deps`, `builder`, `runner`)
- [services/mcp-server/Dockerfile](file:///Users/apple/Desktop/workspace/services/mcp-server/Dockerfile)
- [services/profiles-service/Dockerfile](file:///Users/apple/Desktop/workspace/services/profiles-service/Dockerfile)
- [services/jobs-service/Dockerfile](file:///Users/apple/Desktop/workspace/services/jobs-service/Dockerfile)
- [services/proposals-service/Dockerfile](file:///Users/apple/Desktop/workspace/services/proposals-service/Dockerfile)
- [services/contracts-service/Dockerfile](file:///Users/apple/Desktop/workspace/services/contracts-service/Dockerfile)
- [services/messaging-service/Dockerfile](file:///Users/apple/Desktop/workspace/services/messaging-service/Dockerfile)
- [services/time-tracking-service/Dockerfile](file:///Users/apple/Desktop/workspace/services/time-tracking-service/Dockerfile)
- [services/billing-service/Dockerfile](file:///Users/apple/Desktop/workspace/services/billing-service/Dockerfile)
- [services/notifications-service/Dockerfile](file:///Users/apple/Desktop/workspace/services/notifications-service/Dockerfile)
- [services/email-worker/Dockerfile](file:///Users/apple/Desktop/workspace/services/email-worker/Dockerfile)

### Verified `node:24-bookworm-slim` Digests (`docker buildx imagetools inspect`)
- **Multi-Platform OCI Index (Pinned in all 11 Dockerfiles)**:
  `node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8`
- **`linux/amd64` manifest**:
  `node:24-bookworm-slim@sha256:987aaf3d2df4ec9686fff519d7a4f88b30843b1eed8576c14a045db49fcced96`
- **`linux/arm64/v8` manifest**:
  `node:24-bookworm-slim@sha256:e373d4d34685f44f7e8882ac378dc02e897f0592653dfd0ae70f7a3a6eaf5ef6`

**Strategy:** All 11 Dockerfiles pin the multi-platform OCI index digest so both Apple Silicon (`linux/arm64`) and cloud Linux (`linux/amd64`) runners resolve their native platform layer reproducibly.

---

## 5. Staging Deployment Readiness & Sequence

- **Production Compose Override**: `docker-compose.yml` + `docker-compose.prod.yml` validated (`config --quiet` passed).
- **Port Isolation**: Only `workspace-web` (`3000`) and `workspace-mcp` (`4000`) expose host ports; `4001`–`4009` are internal-only on `supabase_network_workspace`.
- **Resource Limits**: `workspace-web` (`1024m` / `1.0` CPU); `workspace-mcp` and all 9 microservices (`512m` / `0.5` CPU).
- **Vercel Compatibility**: Unsetting `*_SERVICE_URL` on Vercel preserves in-process Next.js execution and daily Vercel cron (`/api/email/process`).

### Exact Staging Deployment Sequence (When Approved)
1. Provision staging Supabase project and apply migrations (`supabase link` -> `supabase db push`).
2. Seed staging Vault (`app_worker_url`, `app_cron_secret`) if using `pg_cron`.
3. Create `.env.staging` from `.env.staging.example` with fresh staging-only secrets.
4. Validate Compose: `docker compose --env-file .env.staging -f docker-compose.yml -f docker-compose.prod.yml config --quiet`.
5. Build & start: `docker compose --env-file .env.staging -f docker-compose.yml -f docker-compose.prod.yml up -d --build`.
6. Verify all 11 containers are `Up (healthy)` and run the Stage 9/11.2 verification checklist.
