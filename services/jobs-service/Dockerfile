# syntax=docker.io/docker/dockerfile:1

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS deps

WORKDIR /app

COPY services/jobs-service/package.json services/jobs-service/package-lock.json ./services/jobs-service/

RUN npm ci --omit=dev --prefix services/jobs-service --no-audit --no-fund

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV HOSTNAME="0.0.0.0"
ENV PORT=4002

RUN groupadd --system --gid 1001 jobs \
  && useradd --system --uid 1001 --gid jobs jobsuser

COPY --from=deps --chown=jobsuser:jobs /app/services/jobs-service/node_modules ./node_modules

COPY --chown=jobsuser:jobs services/jobs-service/package.json ./services/jobs-service/package.json
COPY --chown=jobsuser:jobs services/jobs-service/tsconfig.json ./services/jobs-service/tsconfig.json
COPY --chown=jobsuser:jobs services/jobs-service/src ./services/jobs-service/src

COPY --chown=jobsuser:jobs packages/shared-types ./packages/shared-types
COPY --chown=jobsuser:jobs packages/supabase-kit ./packages/supabase-kit
COPY --chown=jobsuser:jobs packages/service-client ./packages/service-client
COPY --chown=jobsuser:jobs lib/domain/jobs.ts ./lib/domain/jobs.ts
COPY --chown=jobsuser:jobs lib/domain/job-management.ts ./lib/domain/job-management.ts
COPY --chown=jobsuser:jobs lib/domain/account.ts ./lib/domain/account.ts
COPY --chown=jobsuser:jobs lib/domain/public-profiles.ts ./lib/domain/public-profiles.ts
COPY --chown=jobsuser:jobs lib/types.ts ./lib/types.ts
COPY --chown=jobsuser:jobs lib/mock-data.ts ./lib/mock-data.ts
COPY --chown=jobsuser:jobs lib/email ./lib/email
COPY --chown=jobsuser:jobs lib/supabase/admin.ts ./lib/supabase/admin.ts

USER jobsuser

EXPOSE 4002

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4002/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["./node_modules/.bin/tsx", "--tsconfig", "services/jobs-service/tsconfig.json", "services/jobs-service/src/index.ts"]
