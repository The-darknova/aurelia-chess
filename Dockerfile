FROM node:24-alpine

WORKDIR /app

# Install production dependencies only for minimal footprint
COPY package.json pnpm-lock.yaml ./
RUN COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack enable \
  && pnpm install --prod --frozen-lockfile \
  && rm -rf "$(pnpm store path)"

# Copy application source
COPY server/ ./server/
COPY public/ ./public/
COPY harness/ ./harness/
COPY mcp-server.js LICENSE ./

# Prepare writable data directory owned by non-root node user
RUN mkdir -p /app/data && chown -R node:node /app

USER node

ENV NODE_ENV=production \
    PORT=3847 \
    HOST=0.0.0.0

EXPOSE 3847

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3847/api/health || exit 1

CMD ["node", "server/index.js"]
