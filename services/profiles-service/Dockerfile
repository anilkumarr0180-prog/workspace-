# syntax=docker.io/docker/dockerfile:1

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS deps

WORKDIR /app

COPY services/profiles-service/package.json services/profiles-service/package-lock.json ./services/profiles-service/

RUN npm ci --omit=dev --prefix services/profiles-service --no-audit --no-fund

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV HOSTNAME="0.0.0.0"
ENV PORT=4001

RUN groupadd --system --gid 1001 profiles \
  && useradd --system --uid 1001 --gid profiles profilesuser

COPY --from=deps --chown=profilesuser:profiles /app/services/profiles-service/node_modules ./node_modules

COPY --chown=profilesuser:profiles services/profiles-service/package.json ./services/profiles-service/package.json
COPY --chown=profilesuser:profiles services/profiles-service/tsconfig.json ./services/profiles-service/tsconfig.json
COPY --chown=profilesuser:profiles services/profiles-service/src ./services/profiles-service/src

COPY --chown=profilesuser:profiles packages/shared-types ./packages/shared-types
COPY --chown=profilesuser:profiles packages/supabase-kit ./packages/supabase-kit
COPY --chown=profilesuser:profiles packages/service-client ./packages/service-client
COPY --chown=profilesuser:profiles lib/domain/profile.ts ./lib/domain/profile.ts
COPY --chown=profilesuser:profiles lib/domain/public-profiles.ts ./lib/domain/public-profiles.ts
COPY --chown=profilesuser:profiles lib/domain/freelancers.ts ./lib/domain/freelancers.ts
COPY --chown=profilesuser:profiles lib/types.ts ./lib/types.ts
COPY --chown=profilesuser:profiles lib/mock-data.ts ./lib/mock-data.ts

USER profilesuser

EXPOSE 4001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4001/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["./node_modules/.bin/tsx", "--tsconfig", "services/profiles-service/tsconfig.json", "services/profiles-service/src/index.ts"]
