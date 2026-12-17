# Workspace — Infrastructure & Deployment Documentation

Welcome to the infrastructure, architecture, and operations documentation for **Workspace**, an Upwork-inspired freelancing marketplace.

This documentation is written for both new contributors and DevOps engineers. Every command, port, service name, and configuration described here is based directly on the current repository implementation. Where a cloud setting or operational process cannot be verified from the repository alone, it is explicitly marked as **Not verified**.

---

## Project Overview

Workspace connects clients and freelancers with end-to-end workflows for:
- User profiles and talent discovery
- Job postings and saved jobs
- Proposals and interview/hiring workflows
- Contracts, milestones, and deliverables
- Real-time messaging, attachments, and audio/video calls
- Hourly time tracking, work diary screenshots, and timesheets
- Dual-gateway billing and payouts (Stripe for USD / Razorpay for INR)
- In-app notifications and asynchronous email delivery
- An OAuth-protected Model Context Protocol (MCP) server

---

## Technology Stack

| Layer | Technology (Verified in Repository) |
| :--- | :--- |
| **Frontend & BFF** | Next.js 16 (`^16.5.0`, App Router, Turbopack), React 19 (`19.3.0`), TypeScript 5, Tailwind CSS v4 |
| **Backend Microservices** | 10 standalone Node.js 24 (`node:24-bookworm-slim`) TypeScript services (`services/*`) |
| **Database & Auth** | Supabase (PostgreSQL `major_version = 17`), Supabase Auth, Row-Level Security (RLS), `@supabase/ssr` |
| **Realtime & Storage** | Supabase Realtime (Broadcast, Presence, Postgres Changes), Supabase Storage (`avatars`, `workspace-message-attachments`, `work-diary-screenshots`) |
| **Payments** | Stripe (`stripe ^23.2.0`) and Razorpay (`razorpay ^2.9.8`) |
| **Email** | Nodemailer (`^10.3.1`), Resend (`^6.37.0`), and local Mailpit SMTP (`54325`) |
| **Containers** | Docker & Docker Compose (`docker-compose.yml`, `docker-compose.prod.yml`) |
| **Cloud Hosting (Web)** | Vercel (`vercel.json` with daily cron `/api/email/process`) |

---

## Documentation Index

| Document | Description |
| :--- | :--- |
| [System Architecture](architecture/SYSTEM_ARCHITECTURE.md) | Complete architecture, Mermaid diagrams, Next.js BFF, all 10 microservices, RLS, Realtime, and Local Docker vs. Vercel differences |
| [Docker Operations](docker/DOCKER_OPERATIONS.md) | Beginner-friendly Docker/Compose guide, all 11 containers, ports, health checks, logs, rebuilds, and volume preservation |
| [Deployment Guide](deployment/DEPLOYMENT_GUIDE.md) | GitHub + Vercel + Supabase workflow, Preview vs. Production deployments, verification, and rollback procedures |
| [Environment Configuration](environments/ENVIRONMENT_CONFIGURATION.md) | Local, staging, Preview, and Production environment separation, Supabase project mapping, and safe secret handling |
| [Staging Environment Setup](operations/STAGING_ENVIRONMENT_SETUP.md) | Existing staging preparation checklist, per-service env matrix, and Docker digest pinning notes |
| [Database Backup & Recovery](operations/DATABASE_BACKUP_AND_RECOVERY.md) | Backup concepts, Supabase/PostgreSQL 17 options, Storage object backups, recovery checklist, and unverified automation notes |
| [Troubleshooting](operations/TROUBLESHOOTING.md) | Step-by-step fixes for Docker, health checks, port conflicts, env vars, Supabase, Vercel, and service communication |
| [Security Guidelines](security/SECURITY_GUIDELINES.md) | Env var safety, RLS, inter-service auth, Docker hardening, Stripe/Razorpay webhooks, GitHub secret protection, and checklist |

---

## Local Development Overview

You can run Workspace locally in two ways depending on your task:

1. **Standard Next.js Development (Fastest for UI/API work)**
   - Start local Supabase (`supabase start`) so PostgreSQL 17, Auth, Realtime, Storage, and Mailpit are running on your machine.
   - Copy `.env.example` to `.env.local` and populate your local Supabase keys.
   - Run `npm run dev` to start Next.js on `http://localhost:3000`.
   - Because microservice URLs (`PROFILES_SERVICE_URL`, etc.) are unset in `.env.local`, Next.js executes domain logic **in-process** via built-in fallbacks.

2. **Full Docker Compose Stack (11 Containers)**
   - Start local Supabase first (`supabase start`), which creates the external Docker network `supabase_network_workspace`.
   - Run `docker compose --env-file .env.local up -d --build` (or pass your Compose env file) to run `workspace-web` plus all 10 microservices in containers.
   - See [Docker Operations](docker/DOCKER_OPERATIONS.md) for full details and safe commands.

---

## Deployment Overview

> **Important:** **Vercel hosts the Next.js application (`workspace-web`) only.** Vercel does **not** host the 10 local Docker Compose microservices.

- When deployed to **Vercel**, `*_SERVICE_URL` environment variables are left unset. Next.js API routes and Server Actions automatically fall back to their **in-process** implementations in `lib/`, and Vercel Cron triggers `/api/email/process` daily (`0 4 * * *` in [vercel.json](../vercel.json)).
- When deployed via **Docker Compose** (`docker-compose.yml` + `docker-compose.prod.yml`) on a container host, `workspace-web` forwards requests to the 10 microservices over the internal Docker network, and `workspace-email-worker` polls the email outbox every 5 seconds.
- See [Deployment Guide](deployment/DEPLOYMENT_GUIDE.md) for the complete GitHub, Vercel, and Supabase deployment workflow.
