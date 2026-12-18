# syntax=docker.io/docker/dockerfile:1

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS deps

WORKDIR /app

COPY services/contracts-service/package.json services/contracts-service/package-lock.json ./services/contracts-service/

RUN npm ci --omit=dev --prefix services/contracts-service --no-audit --no-fund

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV HOSTNAME="0.0.0.0"
ENV PORT=4004

RUN groupadd --system --gid 1001 contracts \
  && useradd --system --uid 1001 --gid contracts contractsuser

COPY --from=deps --chown=contractsuser:contracts /app/services/contracts-service/node_modules ./node_modules

COPY --chown=contractsuser:contracts services/contracts-service/package.json ./services/contracts-service/package.json
COPY --chown=contractsuser:contracts services/contracts-service/tsconfig.json ./services/contracts-service/tsconfig.json
COPY --chown=contractsuser:contracts services/contracts-service/src ./services/contracts-service/src

COPY --chown=contractsuser:contracts packages/shared-types ./packages/shared-types
COPY --chown=contractsuser:contracts packages/supabase-kit ./packages/supabase-kit
COPY --chown=contractsuser:contracts packages/service-client ./packages/service-client
COPY --chown=contractsuser:contracts lib/domain/contracts.ts ./lib/domain/contracts.ts
COPY --chown=contractsuser:contracts lib/domain/public-profiles.ts ./lib/domain/public-profiles.ts
COPY --chown=contractsuser:contracts lib/types.ts ./lib/types.ts

USER contractsuser

EXPOSE 4004

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4004/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["./node_modules/.bin/tsx", "--tsconfig", "services/contracts-service/tsconfig.json", "services/contracts-service/src/index.ts"]
