# Docker Operations Guide

This guide explains how to run, monitor, update, and troubleshoot **Workspace** using Docker and Docker Compose—even if you are new to containers.

---

## 1. Docker & Docker Compose in Plain English

- **Docker** packages each application (Node.js, dependencies, and code) into a standardized, isolated unit called a **container** so it runs the same way on every machine.
- **Docker Compose** (`docker-compose.yml`) is a blueprint that starts, networks, and monitors all **11 Workspace containers** with a single command.
- **External Network Prerequisite**: Workspace containers attach to an external Docker network named `supabase_network_workspace` (defined at the bottom of `docker-compose.yml`). You **must** start local Supabase (`supabase start`) before starting Workspace containers so this network and `kong:8000` exist.

---

## 2. All 11 Workspace Containers

All 11 containers use `node:24-bookworm-slim` images, `restart: unless-stopped`, and run as non-root users inside the containers.

| Service Name | Container Name | Host Port | Resources (RAM / CPU) | Health Check | Responsibility | Key Dependencies |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `workspace-web` | `workspace_web` | `3000:3000` | `1024m` / `1.0` | `http://127.0.0.1:3000/api/health` (30s) | Next.js 16 frontend & BFF | `kong:8000`, `workspace-profiles`, `jobs`, `proposals`, `contracts`, `messaging`, `time-tracking`, `billing`, `notifications` |
| `workspace-mcp` | `workspace_mcp` | `4000:4000` | `512m` / `0.5` | `http://127.0.0.1:4000/health` (30s) | OAuth-protected MCP HTTP server | `kong:8000`, `workspace-notifications` |
| `workspace-profiles` | `workspace_profiles` | `127.0.0.1:4001:4001` | `512m` / `0.5` | `http://127.0.0.1:4001/health` (30s) | Profiles & freelancer discovery (RLS) | `kong:8000`, `workspace-notifications` |
| `workspace-jobs` | `workspace_jobs` | `127.0.0.1:4002:4002` | `512m` / `0.5` | `http://127.0.0.1:4002/health` (30s) | Job listings, categories, saved jobs | `kong:8000`, `workspace-notifications` |
| `workspace-proposals` | `workspace_proposals` | `127.0.0.1:4003:4003` | `512m` / `0.5` | `http://127.0.0.1:4003/health` (30s) | Proposal submission & hiring | `kong:8000`, `workspace-notifications`, `workspace-messaging`, `workspace-web` |
| `workspace-contracts` | `workspace_contracts` | `127.0.0.1:4004:4004` | `512m` / `0.5` | `http://127.0.0.1:4004/health` (30s) | Contracts & milestones | `kong:8000`, `workspace-notifications`, `workspace-messaging`, `workspace-web` |
| `workspace-messaging` | `workspace_messaging` | `127.0.0.1:4005:4005` | `512m` / `0.5` | `http://127.0.0.1:4005/health` (30s) | Messaging, attachment uploads, call/meeting scheduling | `kong:8000`, `workspace-notifications`, `workspace-proposals`, Mailpit (`host.docker.internal:54325`) |
| `workspace-time-tracking` | `workspace_time_tracking` | `127.0.0.1:4006:4006` | `512m` / `0.5` | `http://127.0.0.1:4006/health` (30s) | Timers, work diary, timesheets (RLS) | `kong:8000` |
| `workspace-billing` | `workspace_billing` | `127.0.0.1:4007:4007` | `512m` / `0.5` | `http://127.0.0.1:4007/health` (30s) | Stripe/Razorpay payments, webhooks, payouts | `kong:8000`, `workspace-notifications`, `workspace-messaging`, `workspace-web` |
| `workspace-notifications` | `workspace_notifications` | `127.0.0.1:4008:4008` | `512m` / `0.5` | `http://127.0.0.1:4008/health` (30s) | In-app notifications & email dispatch | `kong:8000`, Mailpit/SMTP (`host.docker.internal:54325`) |
| `workspace-email-worker` | `workspace_email_worker` | None (`expose: 4009`) | `512m` / `0.5` | `http://127.0.0.1:4009/health` (30s) | Polls `email_outbox` every 5s | `kong:8000`, `workspace-notifications`, Mailpit/SMTP (`host.docker.internal:54325`) |

> **Production/Staging Port Isolation (`docker-compose.prod.yml`)**: When running with `-f docker-compose.yml -f docker-compose.prod.yml`, host port bindings for `workspace-profiles` through `workspace-notifications` (`4001`–`4008`) are removed (`!reset []`), leaving only `workspace-web` (`3000`) and `workspace-mcp` (`4000`) exposed on the host.

### Multi-Platform Image Pinning (`linux/arm64` & `linux/amd64`)
All 11 Dockerfiles (`Dockerfile` and `services/*/Dockerfile`) pin the official **multi-platform OCI index digest** for `node:24-bookworm-slim`:
- `node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8`
- **Apple Silicon Macs (`linux/arm64`)**: Docker automatically resolves the `linux/arm64/v8` manifest and builds natively without emulation.
- **Cloud Linux Servers (`linux/amd64`)**: Docker automatically resolves the `linux/amd64` manifest. To cross-build an AMD64 image from an Apple Silicon Mac, use Docker Buildx:
  ```bash
  docker buildx build --platform linux/amd64 -t workspace-web:amd64 -f Dockerfile .
  ```

---

## 3. Starting and Stopping Containers

### Step 1: Ensure Local Supabase is Running
Local Supabase creates the `supabase_network_workspace` network and starts PostgreSQL, Auth, Kong, Storage, and Mailpit.

```bash
supabase start
```

### Step 2: Start All 11 Workspace Containers (Local)
Always pass `--env-file .env.local` so Docker Compose substitutes variables like `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` and `SUPABASE_SERVICE_ROLE_KEY`:

```bash
docker compose --env-file .env.local up -d --build
```
- `--env-file .env.local`: Reads environment variables from `.env.local` (never `.env.example`).
- `up -d`: Starts containers in the background (detached mode).
- `--build`: Builds Docker images from `Dockerfile` and `services/*/Dockerfile` if code changed.

### Step 3: Start with Production/Staging Port Isolation
```bash
docker compose --env-file .env.staging -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

### Stopping Containers Safely
```bash
docker compose --env-file .env.local down
```
- `down` stops and removes the 11 Workspace containers. It does **not** remove external Supabase containers or database volumes.

---

## 4. Checking Container Health

List all Workspace containers and their health status (`Up (healthy)`):

```bash
docker compose ps
```

Test individual service health endpoints from your host machine:

```bash
# Next.js Web / BFF
curl -s http://127.0.0.1:3000/api/health

# MCP Server and internal microservices (in default local mode)
curl -s http://127.0.0.1:4000/health
curl -s http://127.0.0.1:4001/health
curl -s http://127.0.0.1:4007/health
```

For `workspace-email-worker` (which has no host port), check inside the container:

```bash
docker exec workspace_email_worker node -e "fetch('http://127.0.0.1:4009/health').then(r=>r.text()).then(console.log)"
```

---

## 5. Logs, Restarting, Rebuilding, and Updating Services

### View Logs
```bash
# Follow logs for all services (press Ctrl+C to exit)
docker compose logs -f

# Follow the last 100 lines for a single service (e.g., billing)
docker compose logs -f --tail=100 workspace-billing
```

### Restart a Single Service
```bash
docker compose --env-file .env.local restart workspace-web
```

### Rebuild and Update a Single Service
After editing code in one service (for example, `services/proposals-service`):

```bash
docker compose --env-file .env.local up -d --build --no-deps workspace-proposals
```
- `--no-deps` avoids restarting unrelated services.

### Validate Compose Syntax Before Starting
```bash
docker compose --env-file .env.local -f docker-compose.yml -f docker-compose.prod.yml config --quiet
```
Exits with code `0` if the configuration is valid.

---

## 6. Preserving Database Volumes and Data

> **WARNING:** Never run `docker volume rm` or `docker compose down -v` or `supabase db reset` unless you intentionally want to wipe your local database.

- Local Supabase PostgreSQL data lives in a persistent Docker volume (`supabase_db_workspace`).
- The Workspace `docker-compose.yml` defines **no** database volumes of its own—stopping Workspace containers with `docker compose down` is safe and preserves all Supabase database data and Storage files.
- To safely stop local Supabase without losing data:
  ```bash
  supabase stop
  ```
  *(Do **not** add `--no-backup` if you want Supabase CLI's local state preserved, and never delete Docker volumes manually.)*

---

## 7. Common Docker Issues (Quick Reference)

- **`network supabase_network_workspace declared as external, but could not be found`**: Run `supabase start` first.
- **Container exits or stays `unhealthy`**: Check `docker compose logs --tail=100 <service-name>` to see missing env vars (like `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` or `SUPABASE_SERVICE_ROLE_KEY`).
- **Build fails with `NEXT_PUBLIC_*` missing in browser**: Remember `NEXT_PUBLIC_*` variables are baked into `workspace-web` at **build time** (`build.args` in `docker-compose.yml`). Rebuild with `--build` after changing them.

For deeper diagnostics, see [Troubleshooting](../operations/TROUBLESHOOTING.md).
