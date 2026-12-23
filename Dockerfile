# syntax=docker/dockerfile:1

# ---------- Stage 1: Install production dependencies ----------
FROM node:24-alpine AS deps

WORKDIR /build

COPY package.json pnpm-lock.yaml ./
RUN COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack enable \
  && pnpm install --prod --frozen-lockfile --ignore-scripts \
  && rm -rf "$(pnpm store path)" /root/.cache /tmp/*

# ---------- Stage 2: Minimal hardened runtime ----------
FROM node:24-alpine AS runtime

# Apply latest OS security updates and strip package managers not needed at runtime
RUN apk upgrade --no-cache \
  && rm -rf /usr/local/lib/node_modules/npm \
            /usr/local/lib/node_modules/corepack \
            /usr/local/bin/npm \
            /usr/local/bin/npx \
            /usr/local/bin/corepack \
            /opt/yarn* \
            /usr/local/bin/yarn \
            /usr/local/bin/yarnpkg \
            /var/cache/apk/* \
            /tmp/*

WORKDIR /app

# Copy production dependencies and application source owned by root (read-only to runtime user)
COPY --from=deps --chown=root:root /build/node_modules ./node_modules
COPY --chown=root:root package.json LICENSE ./
COPY --chown=root:root server/ ./server/
COPY --chown=root:root public/ ./public/

# Enforce read-only app tree; only /app/data is writable by UID/GID 1000 (node)
RUN chmod -R go-w /app \
  && mkdir -p /app/data \
  && chown 1000:1000 /app/data \
  && chmod 0750 /app/data

# Numeric UID/GID satisfies Kubernetes runAsNonRoot policies
USER 1000:1000

ENV NODE_ENV=production \
    PORT=3847 \
    HOST=0.0.0.0 \
    NODE_OPTIONS="--max-old-space-size=192"

EXPOSE 3847
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3847/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "server/index.js"]
