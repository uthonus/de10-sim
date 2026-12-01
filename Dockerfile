# ==============================================================================
# Stage 1: Build TypeScript Backend & Vite/Monaco Frontend
# ==============================================================================
FROM node:22-bookworm-slim AS builder

WORKDIR /build
COPY package.json ./
COPY server/package*.json ./server/
COPY client/package*.json ./client/

RUN npm --prefix server install --no-audit --no-fund \
    && npm --prefix client install --no-audit --no-fund

COPY server ./server
COPY client ./client

RUN npm run build \
    && npm --prefix server prune --omit=dev

# ==============================================================================
# Stage 2: Hardened Non-Root Production Runtime (Verilator 5 + GCC + ccache)
# ==============================================================================
FROM ubuntu:24.04 AS runtime

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      gnupg \
      build-essential \
      verilator \
      ccache \
    && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && apt-get purge -y --auto-remove gnupg \
    && rm -rf /var/lib/apt/lists/*

# Create unprivileged user `de10sim` (no root access; app code is read-only)
RUN groupadd --gid 10001 de10sim \
    && useradd --uid 10001 --gid de10sim --shell /usr/sbin/nologin --create-home de10sim \
    && mkdir -p /var/cache/de10-sim /var/cache/ccache \
    && chown -R de10sim:de10sim /var/cache/de10-sim /var/cache/ccache

WORKDIR /app
COPY --chown=root:root package.json ./
COPY --chown=root:root server/package.json ./server/
COPY --chown=root:root --from=builder /build/server/node_modules ./server/node_modules
COPY --chown=root:root --from=builder /build/server/dist ./server/dist
COPY --chown=root:root --from=builder /build/client/dist ./client/dist

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3001 \
    DE10_CACHE_DIR=/var/cache/de10-sim \
    CCACHE_DIR=/var/cache/ccache \
    MAX_CONCURRENT_COMPILES=2 \
    MAX_COMPILE_QUEUE=6 \
    MAX_ACTIVE_SESSIONS=20 \
    MAX_SESSIONS_PER_IP=2 \
    SESSION_IDLE_TIMEOUT_MS=600000

# Drop root privileges permanently before pre-warming Verilator runtime cache
USER de10sim

# Prebuild `verilated.o` & `verilated_threads.o` into /var/cache/de10-sim during image build
# so the very first user compile after deployment finishes in ~1-2 seconds!
RUN node --input-type=module -e ' \
  const { loadEngineConfig } = await import("./server/dist/core/config.js"); \
  const { ensureRuntimeCache } = await import("./server/dist/core/runtime-cache.js"); \
  const cfg = await loadEngineConfig(); \
  const dir = await ensureRuntimeCache(cfg); \
  if (!dir) { throw new Error("Failed to prebuild Verilator runtime cache"); } \
  console.log("Prebuilt Verilator runtime cache at:", dir); \
'

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT:-3001}/api/health" || exit 1

CMD ["node", "server/dist/web/main.js"]
