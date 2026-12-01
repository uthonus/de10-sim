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

# Create unprivileged user `de10sim` with UID/GID 1000 (matches Hugging Face Spaces runtime UID).
# Ubuntu 24.04 ships a default `ubuntu` user at UID 1000, so remove it first.
# Cache + tmp dirs are world-writable (sticky) so ANY non-root UID the platform injects can still write.
RUN (userdel --remove ubuntu 2>/dev/null || true) \
    && (groupdel ubuntu 2>/dev/null || true) \
    && groupadd --gid 1000 de10sim \
    && useradd --uid 1000 --gid 1000 --shell /usr/sbin/nologin --create-home de10sim \
    && mkdir -p /var/cache/de10-sim /var/cache/ccache /tmp/de10 \
    && chown -R 1000:1000 /var/cache/de10-sim /var/cache/ccache /tmp/de10 \
    && chmod 1777 /tmp /var/cache/de10-sim /var/cache/ccache /tmp/de10

WORKDIR /app
COPY --chown=root:root package.json ./
COPY --chown=root:root server/package.json ./server/
COPY --chown=root:root --from=builder /build/server/node_modules ./server/node_modules
COPY --chown=root:root --from=builder /build/server/dist ./server/dist
COPY --chown=root:root --from=builder /build/client/dist ./client/dist

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3001 \
    HOME=/home/de10sim \
    TMPDIR=/tmp/de10 \
    DE10_TMP_ROOT=/tmp/de10 \
    DE10_CACHE_DIR=/var/cache/de10-sim \
    CCACHE_DIR=/var/cache/ccache \
    MAX_CONCURRENT_COMPILES=2 \
    MAX_COMPILE_QUEUE=6 \
    MAX_ACTIVE_SESSIONS=20 \
    MAX_SESSIONS_PER_IP=2 \
    SESSION_IDLE_TIMEOUT_MS=600000

# Drop root privileges permanently before pre-warming Verilator runtime cache (UID 1000)
USER 1000:1000

# Prebuild `verilated.o` & `verilated_threads.o` into /var/cache/de10-sim during image build
# so the very first user compile after deployment finishes in ~1-2 seconds!
RUN node --input-type=module -e ' \
  const { loadEngineConfig } = await import("./server/dist/core/config.js"); \
  const { ensureRuntimeCache } = await import("./server/dist/core/runtime-cache.js"); \
  const cfg = await loadEngineConfig(); \
  const dir = await ensureRuntimeCache(cfg); \
  if (!dir) { throw new Error("Failed to prebuild Verilator runtime cache"); } \
  console.log("Prebuilt Verilator runtime cache at:", dir); \
' \
    && chmod -R a+rwX /var/cache/de10-sim /var/cache/ccache \
    && rm -rf /tmp/de10/*

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT:-3001}/api/health" || exit 1

CMD ["node", "server/dist/web/main.js"]
