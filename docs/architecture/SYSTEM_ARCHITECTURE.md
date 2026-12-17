# System Architecture

This document explains how **Workspace** is structured, how the Next.js frontend and microservices work together, how data is secured in Supabase PostgreSQL, and how local Docker deployments differ from Vercel cloud deployments.

---

## 1. High-Level Architecture Diagram

The diagram below shows how requests flow in **Local / Docker Compose mode** (with all 11 containers) versus **Vercel mode** (in-process fallback):

```mermaid
flowchart TB
    Browser["User Browser / Client App"]
    MCPClient["External MCP Client (OAuth Bearer)"]

    subgraph WebLayer["Next.js 16 Application (workspace-web :3000)"]
        Proxy["proxy.ts (Session & Role Guard)"]
        Pages["App Router Pages & Server Components"]
        BFF["API Routes & Server Actions (BFF)"]
        Fallback["In-Process Domain Fallbacks (lib/)"]
    end

    subgraph Microservices["10 Dockerized Microservices (supabase_network_workspace)"]
        MCP["workspace-mcp (:4000)"]
        Profiles["workspace-profiles (:4001)"]
        Jobs["workspace-jobs (:4002)"]
        Proposals["workspace-proposals (:4003)"]
        Contracts["workspace-contracts (:4004)"]
        Messaging["workspace-messaging (:4005)"]
        TimeTracking["workspace-time-tracking (:4006)"]
        Billing["workspace-billing (:4007)"]
        Notifications["workspace-notifications (:4008)"]
        EmailWorker["workspace-email-worker (:4009 internal)"]
    end

    subgraph Supabase["Shared Supabase Platform (PostgreSQL 17)"]
        Kong["Supabase API Gateway (kong:8000 / :54321)"]
        Auth["Supabase Auth (JWT & OAuth Server)"]
        DB["PostgreSQL 17 + RLS + Vault + pg_cron"]
        Realtime["Supabase Realtime (WebSockets)"]
        Storage["Supabase Storage (3 Buckets)"]
    end

    ExtPay["Stripe & Razorpay Gateways / Webhooks"]
    ExtMail["SMTP / Resend / Local Mailpit (:54325)"]

    Browser -->|HTTPS / Cookies| Proxy --> Pages
    Browser -->|API / Actions| BFF
    Browser <-->|WebSockets| Realtime
    MCPClient -->|Bearer JWT| MCP

    BFF -->|"If *_SERVICE_URL set (Docker)"| Microservices
    BFF -->|"If *_SERVICE_URL unset (Vercel / npm run dev)"| Fallback

    Fallback --> Kong
    Microservices -->|"SUPABASE_INTERNAL_URL"| Kong
    Kong --> Auth
    Kong --> DB
    Kong --> Storage

    ExtPay -->|Webhooks| BFF
    BFF -->|Forward Webhook| Billing
    EmailWorker -->|Poll email_outbox| DB
    EmailWorker -->|Send Email| ExtMail
    Notifications -->|Dispatch Email| ExtMail
```

---

## 2. Next.js 16 Frontend & BFF Responsibilities

The Next.js application (`workspace-web`, built from the root [Dockerfile](../../Dockerfile)) serves two roles:

1. **Frontend UI (App Router + React 19)**
   - Renders pages for clients (`/client/*`), freelancers (`/freelancer/*`), shared messaging (`/messages/*`), contracts (`/contracts/[id]`), public profiles (`/freelancers/*`), and OAuth consent (`/oauth/consent`).
   - Uses `proxy.ts` (Next.js request proxy/middleware) on incoming requests to:
     - Validate the user session via `supabase.auth.getUser()`.
     - Redirect unauthenticated users away from `/client`, `/freelancer`, and `/messages` to `/login`.
     - Enforce role-based routing using `public.profiles.active_mode` (`client` vs. `freelancer`).

2. **Backend-for-Frontend (BFF)**
   - Exposes `app/api/*` route handlers and Next.js Server Actions.
   - Authenticates browser cookies via `@supabase/ssr` and extracts the user's Supabase access token (Bearer JWT).
   - **Dual-Mode Execution** (`lib/*/proxy-helper.ts` and API route handlers):
     - When a microservice URL (e.g., `PROPOSALS_SERVICE_URL`, `BILLING_SERVICE_URL`) is configured, the BFF forwards the request over HTTP to that microservice with the user's `Authorization: Bearer <token>` (and `X-Internal-Service-Token` for internal-secret-protected endpoints).
     - When the microservice URL is **unset** (or unreachable on initial connection, depending on helper), the BFF gracefully falls back to **in-process execution** inside Next.js using `lib/`.

---

## 3. The 10 Backend Microservices

All 10 microservices live under `services/` and run on Node.js 24 (`node:24-bookworm-slim`) using shared workspace packages (`packages/shared-types`, `packages/supabase-kit`, `packages/service-client`).

| # | Service Directory | Container Name | Port | Primary Responsibilities |
| :--- | :--- | :--- | :--- | :--- |
| 1 | `services/mcp-server` | `workspace_mcp` | `4000` | Model Context Protocol (MCP) HTTP server with OAuth bearer verification, host/origin allowlists, and rate limiting. |
| 2 | `services/profiles-service` | `workspace_profiles` | `4001` | User profile management, freelancer discovery, and public profile queries (RLS-enforced). |
| 3 | `services/jobs-service` | `workspace_jobs` | `4002` | Job creation, updates, listings, categories, and saved jobs; triggers notifications on job events. |
| 4 | `services/proposals-service` | `workspace_proposals` | `4003` | Proposal submission, status transitions, and hiring triggers; calls messaging and notifications services. |
| 5 | `services/contracts-service` | `workspace_contracts` | `4004` | Contract lifecycle, milestones, and deliverables; posts system messages and notifications. |
| 6 | `services/messaging-service` | `workspace_messaging` | `4005` | Conversation management, message persistence, attachment uploads to Supabase Storage, and call/meeting scheduling. |
| 7 | `services/time-tracking-service` | `workspace_time_tracking` | `4006` | Active timer sessions, time entries, work diary screenshots, and timesheets (RLS-enforced). |
| 8 | `services/billing-service` | `workspace_billing` | `4007` | Stripe & Razorpay checkout, cryptographic webhook verification, payment ledger, and freelancer payouts. |
| 9 | `services/notifications-service` | `workspace_notifications` | `4008` | In-app notification creation/listing and immediate email dispatch via SMTP/Mailpit/Resend. |
| 10 | `services/email-worker` | `workspace_email_worker` | `4009` (internal only) | Background daemon polling `email_outbox` every 5s (`POLL_INTERVAL_MS=5000`) and sending batched emails. Exposes `/health`. |

---

## 4. How Services Communicate

- **Transport**: Internal HTTP/JSON calls using `ServiceHttpClient` from [packages/service-client/src/index.ts](../../packages/service-client/src/index.ts).
- **Timeouts & Degradation**: `ServiceHttpClient` enforces request timeouts (default `2500ms`) using `AbortSignal.timeout` and returns a structured `{ ok: false, degraded: true }` response rather than crashing the caller if a downstream service is unavailable.
- **Docker DNS**: Inside `docker-compose.yml`, services address each other by Docker service name (for example, `http://workspace-notifications:4008` or `http://workspace-messaging:4005`) over the `supabase_network_workspace` bridge network.
- **Inter-Service Calls**:
  - `workspace-web` -> any microservice (`4001`–`4008`) via `*_SERVICE_URL`.
  - `workspace-jobs`, `workspace-proposals`, `workspace-contracts`, `workspace-messaging`, `workspace-billing`, and `workspace-mcp` -> `workspace-notifications` (`NOTIFICATIONS_SERVICE_URL`).
  - `workspace-proposals`, `workspace-contracts`, and `workspace-billing` -> `workspace-messaging` (`MESSAGING_SERVICE_URL`) for system messages.
  - `workspace-messaging` -> `workspace-proposals` (`PROPOSALS_SERVICE_URL`).

---

## 5. Shared Supabase PostgreSQL Architecture

Workspace uses a **shared-database pattern**: all services connect to the same Supabase PostgreSQL 17 instance (`major_version = 17` in [supabase/config.toml](../../supabase/config.toml)).

- **Schema Management**: Managed via **51 versioned SQL migrations** in `supabase/migrations/` using the Supabase CLI (`supabase db push`).
- **Internal vs. Public URL**:
  - Browser clients use `NEXT_PUBLIC_SUPABASE_URL` (e.g., `http://127.0.0.1:54321` locally, or `https://<project-ref>.supabase.co` in cloud).
  - Dockerized services use `SUPABASE_INTERNAL_URL` (set to `http://kong:8000` for local Docker Supabase, or the HTTPS Supabase Cloud URL in staging).
- **Supabase Storage Buckets**:
  - `avatars` (public user profile images)
  - `workspace-message-attachments` (private chat attachments accessed via signed URLs)
  - `work-diary-screenshots` (hourly time-tracking screenshots)
- **Database Extensions & Vault**:
  - `pg_cron` and `pg_net` with Supabase Vault secrets (`app_cron_secret`, `app_worker_url`) are used by migration `20261103000003_supabase_cron_email_worker.sql` to trigger email processing when no dedicated worker container is running.

---

## 6. Authentication, Authorization, and RLS

1. **User Authentication (Supabase Auth)**
   - Users sign in via Supabase Auth, which issues JWT access tokens and refresh tokens.
   - `proxy.ts` verifies the user on every page request using `supabase.auth.getUser()`.
   - OAuth 2.0 server support is enabled in `supabase/config.toml` (`[auth.oauth_server]`, consent path `/oauth/consent`) for MCP clients.

2. **Row-Level Security (RLS) by Default**
   - `packages/supabase-kit/src/index.ts` provides `createUserScopedClient(accessToken)` and `verifyBearerUser(authHeader)`.
   - Services like `workspace-profiles`, `workspace-jobs`, `workspace-proposals`, `workspace-contracts`, and `workspace-time-tracking` **do not receive `SUPABASE_SERVICE_ROLE_KEY`**. They forward the caller's Bearer JWT to Supabase so PostgreSQL RLS policies strictly enforce who can read or modify each row.

3. **Privileged Service-Role Access (Least Privilege)**
   - Only services that genuinely require cross-user or background admin access (`workspace-web`, `workspace-billing`, `workspace-messaging`, `workspace-notifications`, `workspace-email-worker`, and optionally `workspace-mcp`) receive `SUPABASE_SERVICE_ROLE_KEY`.
   - `createServiceAdminClient()` in `packages/supabase-kit/src/admin.ts` explicitly throws an error if ever called in a browser (`typeof window !== 'undefined'`).

4. **Service-to-Service Authentication**
   - Internal calls include `X-Internal-Service-Token` using `INTERNAL_SERVICE_SECRET`, verified with constant-time comparison (`crypto.timingSafeEqual`).

---

## 7. Messaging Architecture (Supabase Realtime)

Workspace delivers real-time chat, typing indicators, presence, notifications, and call signaling using **Supabase Realtime** WebSockets:

- **Instant Chat (`components/messages/use-realtime-chat.ts`)**:
  - Subscribes to channel `conversation-${conversationId}` with `broadcast` (`new_message` events for sub-100ms delivery) and `presence` (`key: currentUserId`).
  - If the WebSocket disconnects, a fallback polling timer runs every 6 seconds (`6000ms`) to recover missed messages.
  - Persistent message history and file attachments are stored in PostgreSQL and `workspace-message-attachments` via the messaging API / `workspace-messaging`.
- **Presence & Live Updates**:
  - Global online presence uses `global-presence`.
  - Navbar notifications use `realtime-navbar-${user.id}` and notification popovers subscribe to user-specific channels.
  - Contract work diaries (`work-diary-realtime-${contractId}`), contract detail views (`contract-sync-${contractId}`), and dashboards (`client-dashboard-realtime-events`, `freelancer-dashboard-realtime-events`) subscribe to live updates.
  - Audio/video call signaling uses `user-calls-${userId}` and `call-room-${callId}` (`components/calls/call-provider.tsx`).

---

## 8. Local Docker Architecture vs. Vercel Deployment Architecture

Understanding this distinction is critical:

| Aspect | Local / Containerized Docker Compose | Vercel Cloud Deployment |
| :--- | :--- | :--- |
| **What is hosted** | `workspace-web` + all **10 microservices** (11 containers total) | **Only** the Next.js application (`workspace-web`) |
| **Microservice URLs** | Set (`http://workspace-profiles:4001`, etc.) | **Unset** — Next.js uses in-process fallbacks in `lib/` |
| **Email Outbox Worker** | `workspace-email-worker` polls every 5s; `EMAIL_WORKER_MANAGED=true` causes `/api/email/process` to return `skipped: true` | Vercel Cron runs `/api/email/process` daily (`0 4 * * *` in `vercel.json`), or Supabase `pg_cron` triggers it |
| **Standalone MCP Server** | `workspace-mcp` runs on port `4000` | Not hosted by Vercel's Next.js deployment |
| **Supabase** | Local Supabase CLI Docker stack (`127.0.0.1:54321` / `kong:8000`) | Hosted Supabase Cloud (`https://<project-ref>.supabase.co`) |
