# Troubleshooting Guide

Use this guide to diagnose and fix common issues safely without deleting data or exposing secrets.

---

## 1. Common Docker & Compose Problems

### Error: `network supabase_network_workspace declared as external, but could not be found`
- **Cause**: Workspace containers expect local Supabase's Docker network, which only exists after `supabase start`.
- **Fix**:
  ```bash
  supabase start
  docker compose --env-file .env.local up -d
  ```

### Error: Missing or empty variables during `docker compose up`
- **Cause**: Running `docker compose up` without `--env-file .env.local` (Docker Compose reads `.env` by default, not `.env.local`).
- **Fix**: Always pass `--env-file .env.local` (or `--env-file .env.staging` in staging):
  ```bash
  docker compose --env-file .env.local up -d
  ```

### `NEXT_PUBLIC_*` changes did not take effect in `workspace-web`
- **Cause**: `NEXT_PUBLIC_*` variables are baked into the Next.js bundle at **build time** (`build.args` in `docker-compose.yml`).
- **Fix**: Rebuild `workspace-web`:
  ```bash
  docker compose --env-file .env.local up -d --build --no-deps workspace-web
  ```

---

## 2. Container Health Issues

### Container shows `unhealthy` or `Restarting` in `docker compose ps`
- **Safe Diagnostic Steps**:
  1. Check recent logs for the failing service:
     ```bash
     docker compose logs --tail=100 <service-name>
     ```
  2. Inspect the health check output:
     ```bash
     docker inspect --format='{{json .State.Health}}' <container_name>
     ```
  3. Common causes:
     - `Missing SUPABASE_INTERNAL_URL` or `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`
     - `Missing SUPABASE_SERVICE_ROLE_KEY` (for `web`, `billing`, `messaging`, `notifications`, `email-worker`)
     - Local Supabase (`kong:8000`) is stopped or still starting.

---

## 3. Port Conflicts

### Error: `Bind for 0.0.0.0:3000 failed: port is already allocated` (or `4000`–`4008`, `54321`–`54325`)
- **Cause**: Another process (such as `npm run dev` on `3000`, or another project's Supabase) is already using the port.
- **Fix**:
  1. Find which process owns the port (e.g., `3000`):
     ```bash
     lsof -i :3000
     ```
  2. Stop the conflicting process (for example, stop `npm run dev` with `Ctrl+C` before starting `workspace-web` in Docker, or stop Docker `workspace-web` before running `npm run dev`).

---

## 4. Environment Variable Problems

- **Redirect loop or `supabase.auth.getUser()` fails in Docker**:
  - Verify `NEXT_PUBLIC_SUPABASE_URL` and `SUPABASE_INTERNAL_URL` (`http://kong:8000` for local Docker) are both set.
  - Note that `proxy.ts` derives the auth cookie name from `NEXT_PUBLIC_SUPABASE_URL` (`sb-<hostPrefix>-auth-token`). If `NEXT_PUBLIC_SUPABASE_URL` doesn't match what the browser uses, cookies won't match.
- **`/api/admin/health` returns `500` or `401`**:
  - Ensure `ADMIN_HEALTH_SECRET` is set and you are sending `Authorization: Bearer <ADMIN_HEALTH_SECRET>` (or `x-admin-secret`).
- **Emails not sending locally**:
  - Verify `EMAIL_PROVIDER=mailpit`, `LOCAL_SMTP_HOST=host.docker.internal` (in Docker) or `127.0.0.1` (outside Docker), and `LOCAL_SMTP_PORT=54325`. Open Mailpit UI at `http://127.0.0.1:54324`.

---

## 5. Supabase Connectivity Issues

- **Docker container cannot reach Supabase**:
  - Inside Docker Compose, `127.0.0.1` refers to the *container itself*, not your host machine. Containers must use `SUPABASE_INTERNAL_URL=http://kong:8000` on `supabase_network_workspace` (or the `https://<project-ref>.supabase.co` URL for Supabase Cloud).
- **Local Supabase stopped or unhealthy**:
  - Check status safely (without resetting data):
    ```bash
    supabase status
    ```

---

## 6. Vercel Deployment Errors

- **Build fails with TypeScript or ESLint errors**:
  - Run locally before pushing:
    ```bash
    npm run type-check
    npm run lint
    npm run build
    ```
- **API routes fail with `ECONNREFUSED` on Vercel**:
  - Cause: A `*_SERVICE_URL` variable (like `PROPOSALS_SERVICE_URL=http://workspace-proposals:4003`) was accidentally set in Vercel Environment Variables.
  - Fix: **Unset** all `*_SERVICE_URL` variables in Vercel so Next.js uses its in-process `lib/` fallbacks.
- **Vercel Cron `/api/email/process` returns `401 Unauthorized`**:
  - Ensure `CRON_SECRET` is set in Vercel Production Environment Variables and `EMAIL_WORKER_MANAGED` is **not** set to `true` on Vercel.

---

## 7. Service Communication Problems

- **Logs show `downstream_service_unavailable` (`status: 503` or `504`)**:
  - `ServiceHttpClient` (`packages/service-client/src/index.ts`) timed out (default `2500ms`) or could not connect to a microservice.
  - Check that the target container is `Up (healthy)` via `docker compose ps`.
  - Verify `INTERNAL_SERVICE_SECRET` is identical across `workspace-web` and all microservices.
  - Verify `NOTIFICATIONS_SERVICE_URL` and `MESSAGING_SERVICE_URL` use Docker service names (`http://workspace-notifications:4008`, `http://workspace-messaging:4005`).

---

## 8. Email Worker & Billing Issues

- **`workspace-email-worker` not draining `email_outbox`**:
  - Check its internal health endpoint (no host port is bound):
    ```bash
    docker exec workspace_email_worker node -e "fetch('http://127.0.0.1:4009/health').then(r=>r.text()).then(console.log)"
    ```
  - Inspect `lastError` in the JSON output and check `docker compose logs --tail=100 workspace-email-worker`.
  - Note: When `EMAIL_WORKER_MANAGED=true` is set on `workspace-web`, `/api/email/process` intentionally returns `{"skipped": true}` so the worker container handles the outbox without duplicate polling.
- **Stripe or Razorpay webhooks return `400` or fail**:
  - Verify `STRIPE_WEBHOOK_SECRET` or `RAZORPAY_WEBHOOK_SECRET` matches the webhook secret configured for that exact environment (Test vs. Live).
  - Check `workspace-billing` readiness (`curl -s http://127.0.0.1:4007/ready`) and logs (`docker compose logs --tail=100 workspace-billing`).

---

## 9. Safe Troubleshooting Rules

- **Never** run `docker volume rm`, `docker system prune --volumes`, or `supabase db reset` to "fix" a startup error—you will lose local database data.
- **Never** print full `.env.local` contents or `SUPABASE_SERVICE_ROLE_KEY` in terminal screenshots or bug reports.

---

## Related Documentation

- [Docker Operations](../docker/DOCKER_OPERATIONS.md)
- [Deployment Guide](../deployment/DEPLOYMENT_GUIDE.md)
- [Environment Configuration](../environments/ENVIRONMENT_CONFIGURATION.md)
- [Database Backup & Recovery](DATABASE_BACKUP_AND_RECOVERY.md)
