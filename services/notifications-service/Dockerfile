# syntax=docker.io/docker/dockerfile:1

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS deps

WORKDIR /app

COPY package.json package-lock.json ./
COPY services/notifications-service/package.json services/notifications-service/package-lock.json ./services/notifications-service/

RUN npm ci --omit=dev \
  && npm ci --omit=dev --prefix services/notifications-service --no-audit --no-fund

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV HOSTNAME="0.0.0.0"
ENV PORT=4008

RUN groupadd --system --gid 1001 notify \
  && useradd --system --uid 1001 --gid notify notifyuser

COPY --from=deps --chown=notifyuser:notify /app/node_modules ./node_modules
COPY --from=deps --chown=notifyuser:notify /app/services/notifications-service/node_modules ./services/notifications-service/node_modules

COPY --chown=notifyuser:notify services/notifications-service/package.json ./services/notifications-service/package.json
COPY --chown=notifyuser:notify services/notifications-service/tsconfig.json ./services/notifications-service/tsconfig.json
COPY --chown=notifyuser:notify services/notifications-service/src ./services/notifications-service/src

COPY --chown=notifyuser:notify packages/shared-types ./packages/shared-types
COPY --chown=notifyuser:notify packages/supabase-kit ./packages/supabase-kit
COPY --chown=notifyuser:notify packages/service-client ./packages/service-client
COPY --chown=notifyuser:notify lib/email ./lib/email
COPY --chown=notifyuser:notify lib/supabase/admin.ts ./lib/supabase/admin.ts

USER notifyuser

EXPOSE 4008

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4008/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["./services/notifications-service/node_modules/.bin/tsx", "--tsconfig", "services/notifications-service/tsconfig.json", "services/notifications-service/src/index.ts"]
