# syntax=docker.io/docker/dockerfile:1

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS deps

WORKDIR /app

COPY services/messaging-service/package.json services/messaging-service/package-lock.json ./services/messaging-service/

RUN npm ci --omit=dev --prefix services/messaging-service --no-audit --no-fund

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV HOSTNAME="0.0.0.0"
ENV PORT=4005

RUN groupadd --system --gid 1001 messaging \
  && useradd --system --uid 1001 --gid messaging messaginguser

COPY --from=deps --chown=messaginguser:messaging /app/services/messaging-service/node_modules ./node_modules

COPY --chown=messaginguser:messaging services/messaging-service/package.json ./services/messaging-service/package.json
COPY --chown=messaginguser:messaging services/messaging-service/tsconfig.json ./services/messaging-service/tsconfig.json
COPY --chown=messaginguser:messaging services/messaging-service/src ./services/messaging-service/src

COPY --chown=messaginguser:messaging packages/shared-types ./packages/shared-types
COPY --chown=messaginguser:messaging packages/supabase-kit ./packages/supabase-kit
COPY --chown=messaginguser:messaging packages/service-client ./packages/service-client
COPY --chown=messaginguser:messaging lib/domain/messaging-management.ts ./lib/domain/messaging-management.ts
COPY --chown=messaginguser:messaging lib/domain/meeting-management.ts ./lib/domain/meeting-management.ts
COPY --chown=messaginguser:messaging lib/domain/public-profiles.ts ./lib/domain/public-profiles.ts
COPY --chown=messaginguser:messaging lib/messages-cursor.ts ./lib/messages-cursor.ts
COPY --chown=messaginguser:messaging lib/types.ts ./lib/types.ts
COPY --chown=messaginguser:messaging lib/supabase/admin.ts ./lib/supabase/admin.ts
COPY --chown=messaginguser:messaging lib/email ./lib/email

USER messaginguser

EXPOSE 4005

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4005/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["./node_modules/.bin/tsx", "--tsconfig", "services/messaging-service/tsconfig.json", "services/messaging-service/src/index.ts"]
