# syntax=docker.io/docker/dockerfile:1

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS deps

WORKDIR /app

COPY services/billing-service/package.json services/billing-service/package-lock.json ./services/billing-service/

RUN npm ci --omit=dev --prefix services/billing-service --no-audit --no-fund

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV HOSTNAME="0.0.0.0"
ENV PORT=4007

RUN groupadd --system --gid 1001 billing \
  && useradd --system --uid 1001 --gid billing billinguser

COPY --from=deps --chown=billinguser:billing /app/services/billing-service/node_modules ./node_modules

COPY --chown=billinguser:billing services/billing-service/package.json ./services/billing-service/package.json
COPY --chown=billinguser:billing services/billing-service/tsconfig.json ./services/billing-service/tsconfig.json
COPY --chown=billinguser:billing services/billing-service/src ./services/billing-service/src

COPY --chown=billinguser:billing packages/shared-types ./packages/shared-types
COPY --chown=billinguser:billing packages/supabase-kit ./packages/supabase-kit
COPY --chown=billinguser:billing packages/service-client ./packages/service-client
COPY --chown=billinguser:billing lib/payments ./lib/payments
COPY --chown=billinguser:billing lib/services/payout-engine.ts ./lib/services/payout-engine.ts
COPY --chown=billinguser:billing lib/services/payment-recovery.ts ./lib/services/payment-recovery.ts
COPY --chown=billinguser:billing lib/stripe.ts ./lib/stripe.ts
COPY --chown=billinguser:billing lib/razorpay.ts ./lib/razorpay.ts
COPY --chown=billinguser:billing lib/supabase/admin.ts ./lib/supabase/admin.ts
COPY --chown=billinguser:billing lib/types.ts ./lib/types.ts

USER billinguser

EXPOSE 4007

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4007/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["./node_modules/.bin/tsx", "--tsconfig", "services/billing-service/tsconfig.json", "services/billing-service/src/index.ts"]
