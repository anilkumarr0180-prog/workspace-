# Workspace Database Backup and Disaster Recovery Runbook

> **Scope:** Next.js 16 + 10 Dockerized Node.js 24 microservices sharing Supabase PostgreSQL 17, Supabase Auth, Supabase Storage, and PostgreSQL RLS.
> **Policy:** Never commit secrets, connection strings with passwords, or dump files to Git. Store all backups encrypted at rest.

---

## 1. Verified Architecture vs. Recommendations

| Component | Verified in Repository | Recommendation / Operational Assumption |
| :--- | :--- | :--- |
| **PostgreSQL Engine** | `major_version = 17` ([supabase/config.toml](file:///Users/apple/Desktop/workspace/supabase/config.toml#L43)), local DB port `54322`, API `54321`. | Match `pg_dump` / `pg_restore` major version (`17.x`) in all backup/recovery runners. |
| **Schema & Migrations** | `51` versioned SQL migrations in `supabase/migrations/` (`20261022000001` – `20261204000001`) managed via Supabase CLI. | Never edit applied migrations; only append forward migrations or restore full snapshots. |
| **Database Extensions & Vault** | Uses `pg_cron`, `pg_net`, and Supabase Vault (`app_cron_secret`, `app_worker_url`). | Document Vault re-seeding after logical restores, as Vault keys are environment-specific. |
| **Supabase Auth** | `auth.users` / `auth.identities` linked by foreign keys to `public.profiles` and downstream tables. | Back up `auth` schema alongside `public` when performing logical dumps, or use Supabase physical backups. |
| **Supabase Storage** | Uses buckets `avatars` (public), `workspace-message-attachments` (private, signed URLs), and `work-diary-screenshots`. | Back up **both** `storage.*` metadata tables AND the underlying S3/object-store blobs. |
| **Point-in-Time Recovery (PITR)** | **Not verified as enabled** (depends on Supabase Cloud Pro+ PITR add-on). | Verify PITR status in Supabase Dashboard before assuming sub-daily RPO. |

---

## 2. Backup Frequency, Retention, Encryption, and Access Restrictions

### Recommended Schedule & Retention
- **Staging**:
  - Daily logical schema + data dump (`pg_dump`), retained **7–14 days**.
  - Pre-migration snapshot before every `supabase db push`.
- **Production**:
  - **Platform-managed physical backup / PITR** (if enabled on Supabase Pro+): continuous WAL archiving + daily base backups, **7–30 days** retention depending on compliance requirements.
  - **Independent logical backup** (`pg_dump` custom format `-Fc`): daily automated job to encrypted object storage (S3/GCS with SSE-KMS), retained **30 days** (daily) + **90 days** (weekly).
  - **Storage object sync**: daily incremental sync (`rclone` / `aws s3 sync`) to a separate-region versioned bucket.

### Encryption & Access Control
- **At Rest**: Encrypt all dump artifacts with KMS-managed keys or `age` / `gpg` before uploading off-host.
- **In Transit**: Enforce `sslmode=require` (or `verify-full`) for all `pg_dump` / `psql` / `pg_restore` connections.
- **Least Privilege**: Restrict backup bucket access to a dedicated backup IAM role; deny `s3:DeleteObject` to application/CI roles; restrict restore credentials to senior DBAs/SREs with MFA.

---

## 3. PostgreSQL Schema and Data Backup Procedures

### 3.1 Using Supabase CLI (Logical Schema + Data)
```bash
# 1. Dump roles, schema, and data separately (recommended for clean cross-env restore)
supabase db dump --db-url "$SUPABASE_DB_URL" -f roles.sql --role-only
supabase db dump --db-url "$SUPABASE_DB_URL" -f schema.sql
supabase db dump --db-url "$SUPABASE_DB_URL" -f data.sql --data-only --use-copy
```

### 3.2 Using PostgreSQL `pg_dump` (Custom Format for Selective Restore)
Use PostgreSQL 17 client tooling to match `major_version = 17`:

```bash
# Full logical backup of public, auth, storage, and extensions schemas in custom format
pg_dump "$SUPABASE_DB_URL" \
  --format=custom \
  --no-owner \
  --no-acl \
  --schema=public \
  --schema=auth \
  --schema=storage \
  --file="workspace_$(date -u +%Y%m%dT%H%M%SZ).dump"
```

> **Note:** On local Docker Supabase, `supabase_db_workspace` holds the named Docker volume `supabase_db_workspace`. Never run `docker volume rm` or `supabase db reset` on an environment holding unbacked-up data.

---

## 4. Database Restoration into a Separate Recovery Environment

**Rule:** Always restore into a **separate recovery database or staging project** first, verify data integrity and RLS, and only then cut over or promote. Never overwrite a live production database in place without a verified pre-restore snapshot.

```bash
# 1. Provision a clean target recovery database (e.g., new Supabase project or isolated Postgres 17 instance)
# 2. Apply Supabase migrations first if restoring data-only, OR restore full custom dump:
pg_restore \
  --dbname="$RECOVERY_DB_URL" \
  --no-owner \
  --no-acl \
  --single-transaction \
  --exit-on-error \
  workspace_YYYYMMDDTHHMMSSZ.dump
```

If restoring from Supabase CLI split dumps (`roles.sql`, `schema.sql`, `data.sql`):
```bash
psql "$RECOVERY_DB_URL" -v ON_ERROR_STOP=1 -f roles.sql
psql "$RECOVERY_DB_URL" -v ON_ERROR_STOP=1 -f schema.sql
psql "$RECOVERY_DB_URL" -v ON_ERROR_STOP=1 -f data.sql
```

After restore:
1. Run `ANALYZE;` on `public` tables.
2. Verify `supabase_migrations.schema_migrations` matches the `51` migrations in `supabase/migrations/`.
3. Re-seed environment-specific Vault secrets (`app_cron_secret`, `app_worker_url`) — never restore production secrets into staging.

---

## 5. Preserving and Restoring Supabase Storage Objects

PostgreSQL dumps **only** preserve `storage.buckets` and `storage.objects` metadata rows — **not** the binary files.

### Verified Buckets
- `avatars` (public user profile images)
- `workspace-message-attachments` (private chat attachments accessed via signed URLs)
- `work-diary-screenshots` (hourly time-tracking screenshots)

### Backup & Restore Procedure
1. **Backup**: Sync objects via Supabase S3 protocol (`[storage.s3_protocol]` in `supabase/config.toml`) or Supabase Storage API to an encrypted, versioned backup bucket:
   ```bash
   aws s3 sync "s3://${SOURCE_STORAGE_BUCKET}" "s3://${BACKUP_STORAGE_BUCKET}/$(date -u +%Y-%m-%d)/" \
     --endpoint-url "$SUPABASE_S3_ENDPOINT"
   ```
2. **Restore**: Restore `storage.buckets` and `storage.objects` rows in PostgreSQL **and** sync files back to the target project's S3 storage endpoint with matching bucket names and object keys (`<conversationId>/...`, `<userId>/...`, `<contractId>/...`).
3. **Verify**: Confirm `workspace-message-attachments` remains **private** (`public = false`) and signed URL generation works for authorized participants only.

---

## 6. Auth-Related Recovery Considerations

- **`auth.users` & Foreign Keys**: `public.profiles` and downstream tables (`jobs`, `proposals`, `contracts`, `messages`, `time_entries`, `timesheets`) reference `auth.users(id)`. Restoring `public` without `auth` breaks foreign keys and RLS `auth.uid()` checks.
- **Sessions & Refresh Tokens**: Restoring `auth.sessions` and `auth.refresh_tokens` from an older snapshot may invalidate users who rotated passwords or logged in after the backup timestamp. Plan for users to re-authenticate after a disaster recovery cutover.
- **JWT Signing Keys & OAuth**: If restoring into a new Supabase project, JWT secrets and OAuth callback URLs (`site_url`, `additional_redirect_urls` in `supabase/config.toml`) must be updated to match the recovery environment before bringing `workspace-web` and `workspace-mcp` online.

---

## 7. Migration Recovery and Rollback Limitations

- **Forward-Only Migrations**: Supabase CLI (`supabase db push`) tracks applied versions in `supabase_migrations.schema_migrations` and does not automatically execute `down` migrations.
- **Destructive DDL**: `DROP TABLE`, `DROP COLUMN`, or `TRUNCATE` cannot be reversed by re-running migrations; recovery requires restoring from a pre-migration snapshot or PITR.
- **Data-Altering Migrations**: Always take a pre-migration snapshot before deploying migrations that backfill or transform financial tables (`payment_attempts`, `payment_ledger`, `webhook_events`, `timesheets`, `payouts`).
- **Safe Rollback Pattern**:
  1. Deploy backward-compatible schema changes (additive columns/tables) before application cutover.
  2. If a release fails, roll back application containers (`workspace-web` + microservices) first while keeping additive schema intact.
  3. Only restore database snapshots if data corruption occurred.

---

## 8. Point-in-Time Recovery (PITR) Requirements & Limitations

- **Plan Dependency (Unverified / Plan-Dependent)**: PITR is **not** available on Supabase Free or base Pro plans without the PITR add-on enabled. Do not assume PITR is active without confirming in **Supabase Dashboard -> Database -> Backups**.
- **Without PITR (Daily Snapshots Only)**:
  - **RPO**: Up to **24 hours** (data between the last daily snapshot and the incident may be lost).
  - **RTO**: 30–120 minutes depending on database size and Storage object volume.
- **With PITR Enabled**:
  - **RPO**: Seconds to ~2 minutes (WAL archiving interval).
  - **Limitation**: PITR restores the entire PostgreSQL instance to a specific timestamp; Storage binary blobs are **not** rolled back by PostgreSQL PITR and must be reconciled separately.

---

## 9. Post-Recovery Verification Checklist

Run against the recovery environment **before** routing user traffic:

- [ ] **Authentication**: Sign in with test client and freelancer accounts; verify `/client` and `/freelancer` load without redirect loops and `auth.uid()` resolves.
- [ ] **RLS & Isolation**: Verify unauthenticated requests return `401` and cross-user reads/writes on `proposals`, `contracts`, `messages`, and `timesheets` are denied (`403`/`404`).
- [ ] **Profiles & Storage**: Load `/freelancers` and `/freelancers/[username]`; verify `avatars` images load.
- [ ] **Jobs & Saved Jobs**: Verify `/api/jobs`, `/api/categories`, and `/api/saved-jobs` return expected counts and items.
- [ ] **Proposals & Contracts**: Verify proposal listing, contract details, and milestone states match pre-incident expectations.
- [ ] **Messaging & Attachments**: Open a conversation, verify message history, and confirm `workspace-message-attachments` signed URLs work for participants and fail for non-participants.
- [ ] **Time Tracking**: Verify `active_timer_sessions`, `time_entries`, `work_diary_slots`, and `timesheets` totals match, and `work-diary-screenshots` load.
- [ ] **Billing & Ledger**: Verify `payment_attempts`, `payment_ledger`, `webhook_events`, and `payouts` row counts and balances; confirm `workspace-billing` `/ready` returns `200` and webhook signature checks reject invalid signatures (`400`).
- [ ] **Background Workers**: Confirm `workspace-email-worker` `/health` is `ok` and Vault `app_cron_secret` matches `CRON_SECRET` if `pg_cron` is active.
