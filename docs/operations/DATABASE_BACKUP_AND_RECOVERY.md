# Database Backup and Recovery Runbook

> **Scope:** Workspace PostgreSQL 17 database, Supabase Auth (`auth` schema), and Supabase Storage buckets.
> **Important:** Automated off-host backup scripts and Point-in-Time Recovery (PITR) are **Not verified** as active in this repository. Restore procedures documented below have **Not been tested** in an automated DR drill unless performed manually by an operator.

---

## 1. Database Backup Concepts (Beginner-Friendly)

A complete backup of Workspace requires **two** separate parts:
1. **PostgreSQL Database Backup**: Saves your tables, users (`auth.users`), Row-Level Security (RLS) policies, and Storage metadata (`storage.objects`).
2. **Supabase Storage Object Backup**: Saves the actual uploaded files (avatars, chat attachments, work-diary screenshots). **A PostgreSQL dump does NOT include the actual files stored in Storage buckets.**

### Key Terms
- **RPO (Recovery Point Objective)**: Maximum acceptable amount of data loss measured in time (e.g., 24 hours with daily backups).
- **RTO (Recovery Time Objective)**: Maximum acceptable downtime to restore service.
- **Logical Backup (`pg_dump`)**: Exports SQL/archive files that can be restored into any PostgreSQL 17 database.
- **Physical Backup / PITR**: Continuous disk-level snapshots + Write-Ahead Log (WAL) archiving managed by Supabase Cloud.

---

## 2. Verified Configuration vs. Unverified / Unimplemented Items

| Component | Verified in Repository | Status / Notes |
| :--- | :--- | :--- |
| **PostgreSQL Version** | `major_version = 17` ([supabase/config.toml](../../supabase/config.toml#L43)), local DB port `54322` | Match `pg_dump` / `pg_restore` v17 when running manual dumps. |
| **Migrations** | `51` SQL files in `supabase/migrations/` | Forward-only via `supabase db push`. |
| **Vault & Cron** | `pg_cron`, `pg_net`, Vault keys `app_cron_secret`, `app_worker_url` | Vault secrets are environment-specific and must be re-seeded after a restore. |
| **Storage Buckets** | `avatars` (public), `workspace-message-attachments` (private), `work-diary-screenshots` | Must be backed up separately from PostgreSQL. |
| **Supabase Cloud Daily Backups / PITR** | **Not verified** | Depends on Supabase Cloud plan (Pro + PITR add-on). Verify in **Supabase Dashboard -> Database -> Backups**. |
| **Automated Off-Host Backup Cron / CI** | **Not implemented** in repository | No backup automation script or GitHub Action exists in the repo. |
| **Tested Restore Drill** | **Not verified / Untested** | Commands below follow standard PostgreSQL 17 / Supabase CLI practices and must be tested in a staging/recovery project before relying on them. |

---

## 3. PostgreSQL Backup Options

### Option A: Supabase Cloud Platform Backups (Verify in Dashboard)
- Supabase Cloud Pro plans include automated daily backups; Point-in-Time Recovery (PITR) requires the PITR add-on.
- **Action**: Log in to **Supabase Dashboard -> Database -> Backups** for your Production project to verify whether daily backups or PITR are enabled.

### Option B: Manual Logical Backup via Supabase CLI
```bash
supabase db dump --db-url "$SUPABASE_DB_URL" -f roles.sql --role-only
supabase db dump --db-url "$SUPABASE_DB_URL" -f schema.sql
supabase db dump --db-url "$SUPABASE_DB_URL" -f data.sql --data-only --use-copy
```

### Option C: Manual Logical Backup via `pg_dump` (PostgreSQL 17)
```bash
pg_dump "$SUPABASE_DB_URL" \
  --format=custom \
  --no-owner \
  --no-acl \
  --schema=public \
  --schema=auth \
  --schema=storage \
  --file="workspace_$(date -u +%Y%m%dT%H%M%SZ).dump"
```
> **Security:** Never commit `.sql` or `.dump` files to Git, never store unencrypted dumps on shared drives, encrypt dump artifacts before off-host storage, and enforce `sslmode=require` for remote database connections.

### Local Supabase Backup & Data Preservation
- Local Supabase stores PostgreSQL data in the `supabase_db_workspace` Docker volume (port `54322`).
- **Never** run `supabase db reset`, `docker volume rm`, or `docker compose down -v` on a local database containing data you need to keep.
- To stop local Supabase safely without deleting data, run `supabase stop`.
- To take a manual local backup before risky schema work, use `supabase db dump --local -f local_backup.sql` (or `pg_dump` against local port `54322`).

---

## 4. Backing Up Supabase Storage Objects

PostgreSQL backups only save `storage.buckets` and `storage.objects` metadata rows—not the actual files.

Workspace uses three Storage buckets:
1. `avatars` (public profile photos)
2. `workspace-message-attachments` (private chat files served via signed URLs)
3. `work-diary-screenshots` (hourly time-tracking screenshots)

Because `[storage.s3_protocol]` is enabled in `supabase/config.toml`, you can sync objects to an encrypted, versioned S3-compatible backup bucket using the AWS CLI:

```bash
aws s3 sync "s3://${SOURCE_STORAGE_BUCKET}" "s3://${BACKUP_STORAGE_BUCKET}/$(date -u +%Y-%m-%d)/" \
  --endpoint-url "$SUPABASE_S3_ENDPOINT"
```
*(Storage sync automation is currently **Not implemented** in this repository.)*

---

## 5. Database Recovery and Restoration

> **Golden Rule:** Always restore into a **separate recovery database or staging project** first. Never overwrite a live production database in place without a verified pre-restore snapshot.

### Restoring a `pg_dump` Custom Archive
```bash
pg_restore \
  --dbname="$RECOVERY_DB_URL" \
  --no-owner \
  --no-acl \
  --single-transaction \
  --exit-on-error \
  workspace_YYYYMMDDTHHMMSSZ.dump
```

### Restoring Split Supabase CLI Dumps
```bash
psql "$RECOVERY_DB_URL" -v ON_ERROR_STOP=1 -f roles.sql
psql "$RECOVERY_DB_URL" -v ON_ERROR_STOP=1 -f schema.sql
psql "$RECOVERY_DB_URL" -v ON_ERROR_STOP=1 -f data.sql
```

### Important Auth & Vault Notes After Restore
- `public.profiles` and downstream tables (`jobs`, `proposals`, `contracts`, `messages`, `timesheets`) reference `auth.users(id)`. Always restore `auth` alongside `public`.
- Users may need to sign in again if `auth.sessions` / `auth.refresh_tokens` are from an older snapshot.
- Re-seed environment-specific Supabase Vault secrets (`app_cron_secret`, `app_worker_url`)—never copy production secrets into staging.

---

## 6. Safe Recovery Checklist

Run these checks against the **recovery environment** before routing any user traffic:

- [ ] **Migrations**: Confirm `supabase_migrations.schema_migrations` matches the `51` migrations in `supabase/migrations/`.
- [ ] **Authentication**: Sign in as a test client and test freelancer; verify `/client` and `/freelancer` load without redirect loops.
- [ ] **RLS Isolation**: Confirm unauthenticated API requests return `401` and cross-user access to `proposals`, `contracts`, `messages`, and `timesheets` is blocked.
- [ ] **Storage Objects**: Confirm `avatars` images load, `work-diary-screenshots` appear, and `workspace-message-attachments` remains **private** (`public = false`) with working signed URLs.
- [ ] **Billing & Ledger**: Verify row counts in `payment_attempts`, `payment_ledger`, `webhook_events`, and `payouts`, and test `/api/health`.
- [ ] **Email Worker / Vault**: Confirm `app_cron_secret` in Vault matches `CRON_SECRET` (or `workspace-email-worker` `/health` returns `ok`).
