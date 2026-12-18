# syntax=docker.io/docker/dockerfile:1

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS deps

WORKDIR /app

COPY package.json package-lock.json ./
COPY services/email-worker/package.json services/email-worker/package-lock.json ./services/email-worker/

RUN npm ci --omit=dev \
  && npm ci --omit=dev --prefix services/email-worker --no-audit --no-fund

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV HOSTNAME="0.0.0.0"
ENV PORT=4009

RUN groupadd --system --gid 1001 worker \
  && useradd --system --uid 1001 --gid worker emailworker

COPY --from=deps --chown=emailworker:worker /app/node_modules ./node_modules
COPY --from=deps --chown=emailworker:worker /app/services/email-worker/node_modules ./services/email-worker/node_modules

COPY --chown=emailworker:worker services/email-worker/package.json ./services/email-worker/package.json
COPY --chown=emailworker:worker services/email-worker/tsconfig.json ./services/email-worker/tsconfig.json
COPY --chown=emailworker:worker services/email-worker/src ./services/email-worker/src

COPY --chown=emailworker:worker packages/shared-types ./packages/shared-types
COPY --chown=emailworker:worker packages/service-client ./packages/service-client
COPY --chown=emailworker:worker lib/email ./lib/email
COPY --chown=emailworker:worker lib/supabase/admin.ts ./lib/supabase/admin.ts

USER emailworker

EXPOSE 4009

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4009/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["./services/email-worker/node_modules/.bin/tsx", "--tsconfig", "services/email-worker/tsconfig.json", "services/email-worker/src/index.ts"]
