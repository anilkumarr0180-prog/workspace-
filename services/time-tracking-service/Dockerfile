# syntax=docker.io/docker/dockerfile:1

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS deps

WORKDIR /app

COPY services/time-tracking-service/package.json services/time-tracking-service/package-lock.json ./services/time-tracking-service/

RUN npm ci --omit=dev --prefix services/time-tracking-service --no-audit --no-fund

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV HOSTNAME="0.0.0.0"
ENV PORT=4006

RUN groupadd --system --gid 1001 timetracking \
  && useradd --system --uid 1001 --gid timetracking timetrackinguser

COPY --from=deps --chown=timetrackinguser:timetracking /app/services/time-tracking-service/node_modules ./node_modules

COPY --chown=timetrackinguser:timetracking services/time-tracking-service/package.json ./services/time-tracking-service/package.json
COPY --chown=timetrackinguser:timetracking services/time-tracking-service/tsconfig.json ./services/time-tracking-service/tsconfig.json
COPY --chown=timetrackinguser:timetracking services/time-tracking-service/src ./services/time-tracking-service/src

COPY --chown=timetrackinguser:timetracking packages/shared-types ./packages/shared-types
COPY --chown=timetrackinguser:timetracking packages/supabase-kit ./packages/supabase-kit
COPY --chown=timetrackinguser:timetracking packages/service-client ./packages/service-client
COPY --chown=timetrackinguser:timetracking lib/time-tracking-feedback.ts ./lib/time-tracking-feedback.ts
COPY --chown=timetrackinguser:timetracking lib/domain/public-profiles.ts ./lib/domain/public-profiles.ts
COPY --chown=timetrackinguser:timetracking lib/types.ts ./lib/types.ts

USER timetrackinguser

EXPOSE 4006

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4006/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["./node_modules/.bin/tsx", "--tsconfig", "services/time-tracking-service/tsconfig.json", "services/time-tracking-service/src/index.ts"]
