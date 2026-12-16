# syntax=docker.io/docker/dockerfile:1

# ==============================================================================
# Stage 1: deps — Install production dependencies for MCP server and shared lib
# ==============================================================================
FROM node:24-bookworm-slim@sha256:e373d4d34685f44f7e8882ac378dc02e897f0592653dfd0ae70f7a3a6eaf5ef6 AS deps

WORKDIR /app

COPY package.json package-lock.json ./
COPY services/mcp-server/package.json services/mcp-server/package-lock.json ./services/mcp-server/

RUN npm ci --omit=dev \
  && npm ci --omit=dev --prefix services/mcp-server

# ==============================================================================
# Stage 2: runner — Minimal Node 24 production image running as non-root UID 1001
# ==============================================================================
FROM node:24-bookworm-slim@sha256:e373d4d34685f44f7e8882ac378dc02e897f0592653dfd0ae70f7a3a6eaf5ef6 AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV HOSTNAME="0.0.0.0"
ENV PORT=4000

RUN groupadd --system --gid 1001 mcp \
  && useradd --system --uid 1001 --gid mcp mcpuser

COPY --from=deps --chown=mcpuser:mcp /app/node_modules ./node_modules
COPY --from=deps --chown=mcpuser:mcp /app/services/mcp-server/node_modules ./services/mcp-server/node_modules

COPY --chown=mcpuser:mcp tsconfig.json ./tsconfig.json
COPY --chown=mcpuser:mcp services/mcp-server/package.json ./services/mcp-server/package.json
COPY --chown=mcpuser:mcp services/mcp-server/tsconfig.json ./services/mcp-server/tsconfig.json
COPY --chown=mcpuser:mcp services/mcp-server/src ./services/mcp-server/src

COPY --chown=mcpuser:mcp lib/domain ./lib/domain
COPY --chown=mcpuser:mcp lib/email ./lib/email
COPY --chown=mcpuser:mcp lib/supabase/admin.ts ./lib/supabase/admin.ts
COPY --chown=mcpuser:mcp lib/types.ts ./lib/types.ts
COPY --chown=mcpuser:mcp lib/mock-data.ts ./lib/mock-data.ts

USER mcpuser

EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4000/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["./services/mcp-server/node_modules/.bin/tsx", "--tsconfig", "services/mcp-server/tsconfig.json", "services/mcp-server/src/index.ts"]
