# Security Guidelines

This document outlines the security controls implemented in **Workspace** and the operational practices required to keep user data, payments, and credentials safe.

---

## 1. Environment Variable Security

- **Strict `NEXT_PUBLIC_*` Boundary**: Only public URLs, non-sensitive flags, and client publishable keys (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`, `NEXT_PUBLIC_RAZORPAY_KEY_ID`, `NEXT_PUBLIC_ENABLE_SIMULATED_PAYMENTS`, `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_SITE_URL`) may use the `NEXT_PUBLIC_` prefix.
- **Server-Only Secrets**: `SUPABASE_SERVICE_ROLE_KEY`, `INTERNAL_SERVICE_SECRET`, `CRON_SECRET`, `ADMIN_HEALTH_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `SMTP_PASS`, and `RESEND_API_KEY` must **never** be prefixed with `NEXT_PUBLIC_` or passed as Docker `build.args`.
- **Separation of Privilege**:
  - `ADMIN_HEALTH_SECRET` (`/api/admin/health`) and `CRON_SECRET` (`/api/email/process`) must be independent 32-byte random secrets (`openssl rand -hex 32`).
  - Public `/api/health` intentionally returns only status, timestamp, uptime, and service name—no environment or database details.

---

## 2. Supabase Row-Level Security (RLS)

- **JWT & Session Verification**:
  - `proxy.ts` authenticates browser sessions on every protected request via `supabase.auth.getUser()` and enforces role routing from `public.profiles.active_mode`.
  - Microservices validate Bearer JWTs via `verifyBearerUser()` (`packages/supabase-kit/src/index.ts`) before executing user-scoped queries.
- **RLS by Default**: Services use `createUserScopedClient(accessToken)` (`packages/supabase-kit/src/index.ts`), which passes the authenticated user's Bearer JWT to Supabase so PostgreSQL RLS policies enforce data access.
- **Least-Privilege Service Role**:
  - `workspace-profiles`, `workspace-jobs`, `workspace-proposals`, `workspace-contracts`, and `workspace-time-tracking` **do not** receive `SUPABASE_SERVICE_ROLE_KEY`.
  - Only services requiring privileged or background access (`workspace-web`, `workspace-billing`, `workspace-messaging`, `workspace-notifications`, `workspace-email-worker`, and optionally `workspace-mcp`) receive `SUPABASE_SERVICE_ROLE_KEY`.
  - `createServiceAdminClient()` (`packages/supabase-kit/src/admin.ts`) throws an immediate error if invoked in a browser context.
- **Storage Bucket Isolation**: `workspace-message-attachments` is private (`public = false`) and served via signed URLs; `avatars` is public.

---

## 3. Service-to-Service Authentication

- Internal microservice calls made via `ServiceHttpClient` (`packages/service-client/src/index.ts`) attach `X-Internal-Service-Token: <INTERNAL_SERVICE_SECRET>` when `serviceToken` is configured, alongside the caller's `Authorization: Bearer <token>` where applicable.
- Receiving services (such as `workspace-notifications` in `services/notifications-service/src/server.ts`) validate `INTERNAL_SERVICE_SECRET` using constant-time comparison (`crypto.timingSafeEqual`) to prevent timing attacks.
- `workspace-mcp` additionally enforces host/origin allowlists (`MCP_ALLOWED_HOSTS`, `MCP_ALLOWED_ORIGINS`), expected JWT issuer (`MCP_EXPECTED_ISSUER`), and rate limiting (`services/mcp-server/src/rate-limit.ts`).

---

## 4. Docker Container Security

- **Non-Root Execution**: Root `Dockerfile` runs as `nextjs` (UID `1001`), and microservice Dockerfiles create and run as dedicated non-root system users (e.g., `profilesuser` UID `1001`).
- **Network & Port Isolation**:
  - Always use `docker-compose.prod.yml` in staging/production (`-f docker-compose.yml -f docker-compose.prod.yml`) so internal microservices (`4001`–`4008`) bind **no** host ports and are reachable only on `supabase_network_workspace`.
  - `workspace-email-worker` (`4009`) uses `expose` only and never binds a host port.
- **Resource Limits**: Containers enforce `mem_limit` (`1024m` for `workspace-web`, `512m` for microservices) and `cpus` (`1.0` / `0.5`) to prevent resource exhaustion.
- **Build Context Exclusion**: `.dockerignore` excludes `.git`, `.env*` (except `.env.example`), and `supabase/.temp` so secrets are never baked into image layers.
- **Image Digest Pinning**: All 11 Dockerfiles currently pin `node:24-bookworm-slim@sha256:e373d4d34685f44f7e8882ac378dc02e897f0592653dfd0ae70f7a3a6eaf5ef6` (the `linux/arm64` digest). Before building on `linux/amd64` cloud or CI runners, update the pinned digest to match the target architecture (see [Staging Environment Setup](../operations/STAGING_ENVIRONMENT_SETUP.md)).

---

## 5. Payment Credentials and Webhook Security

- **Cryptographic Signature Verification**:
  - `/api/webhooks/stripe` and `/api/webhooks/razorpay` read the raw request body (`await request.text()`) and verify `stripe-signature` / `x-razorpay-signature` before any database writes.
  - Razorpay webhook processing enforces HMAC SHA-256 verification in constant time, deduplication via `public.webhook_events`, and atomic PostgreSQL reconciliation.
- **Test vs. Live Mode**:
  - Local, staging, and Preview environments must use test keys (`pk_test_`, `sk_test_`, `rzp_test_`).
  - Disable simulated payments (`ENABLE_SIMULATED_PAYMENTS=false`, `NEXT_PUBLIC_ENABLE_SIMULATED_PAYMENTS=false`) in staging and production.

---

## 6. GitHub Secret Protection

- **Repository `.gitignore`**: Excludes `.env*` (except `!.env.example`), `*.pem`, `.vercel`, and `node_modules`.
- **Pre-Push Check**: Always run `git status` and `git diff --staged` before pushing to confirm no `.env.local`, `.env.staging`, or `.dump` files are tracked.
- **GitHub Secret Scanning & Push Protection**: **Not verified** from the repository alone—verify in **GitHub Repository -> Settings -> Code security and analysis** that Secret Scanning and Push Protection are enabled.

---

## 7. Production Security Checklist

Before going live in production, verify every item:

- [ ] **Unique Secrets**: Fresh 32-byte random secrets generated for `INTERNAL_SERVICE_SECRET`, `CRON_SECRET`, and `ADMIN_HEALTH_SECRET`.
- [ ] **No Test/Simulated Payments**: `ENABLE_SIMULATED_PAYMENTS=false`, `RAZORPAY_ENVIRONMENT=live`, and live webhook secrets configured.
- [ ] **Supabase Auth URLs**: `Site URL` and redirect URLs in Production Supabase Dashboard point strictly to your production HTTPS domain (no `localhost`).
- [ ] **RLS & Storage**: All tables have RLS enabled; `workspace-message-attachments` is private (`public = false`).
- [ ] **Container Port Isolation** *(if using Docker Compose)*: Deployed with `-f docker-compose.yml -f docker-compose.prod.yml` behind TLS/reverse proxy.
- [ ] **Vercel Env Separation** *(if using Vercel)*: `*_SERVICE_URL` unset; `EMAIL_WORKER_MANAGED` not set to `true`; Preview and Production use separate Supabase projects.
- [ ] **Backups & Monitoring**: Supabase Production backups/PITR verified in Dashboard; `/api/admin/health` monitored with `ADMIN_HEALTH_SECRET`.
