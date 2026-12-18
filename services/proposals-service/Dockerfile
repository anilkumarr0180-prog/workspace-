# syntax=docker.io/docker/dockerfile:1

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS deps

WORKDIR /app

COPY services/proposals-service/package.json services/proposals-service/package-lock.json ./services/proposals-service/

RUN npm ci --omit=dev --prefix services/proposals-service --no-audit --no-fund

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV HOSTNAME="0.0.0.0"
ENV PORT=4003

RUN groupadd --system --gid 1001 proposals \
  && useradd --system --uid 1001 --gid proposals proposalsuser

COPY --from=deps --chown=proposalsuser:proposals /app/services/proposals-service/node_modules ./node_modules

COPY --chown=proposalsuser:proposals services/proposals-service/package.json ./services/proposals-service/package.json
COPY --chown=proposalsuser:proposals services/proposals-service/tsconfig.json ./services/proposals-service/tsconfig.json
COPY --chown=proposalsuser:proposals services/proposals-service/src ./services/proposals-service/src

COPY --chown=proposalsuser:proposals packages/shared-types ./packages/shared-types
COPY --chown=proposalsuser:proposals packages/supabase-kit ./packages/supabase-kit
COPY --chown=proposalsuser:proposals packages/service-client ./packages/service-client
COPY --chown=proposalsuser:proposals lib/domain/proposal-management.ts ./lib/domain/proposal-management.ts
COPY --chown=proposalsuser:proposals lib/domain/public-profiles.ts ./lib/domain/public-profiles.ts
COPY --chown=proposalsuser:proposals lib/types.ts ./lib/types.ts

USER proposalsuser

EXPOSE 4003

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4003/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["./node_modules/.bin/tsx", "--tsconfig", "services/proposals-service/tsconfig.json", "services/proposals-service/src/index.ts"]
