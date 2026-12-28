# syntax=docker/dockerfile:1

FROM node:24-trixie-slim AS builder

WORKDIR /src

RUN corepack enable && corepack prepare pnpm@12.22.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/baton/package.json packages/baton/
COPY packages/cli/package.json packages/cli/
COPY packages/mcp/package.json packages/mcp/
COPY packages/sdk/package.json packages/sdk/
COPY packages/server/package.json packages/server/
COPY packages/shared/package.json packages/shared/
COPY packages/web/package.json packages/web/
COPY fixtures/site/package.json fixtures/site/
COPY examples/upload-listing/package.json examples/upload-listing/

RUN pnpm install --frozen-lockfile

COPY tsconfig.json tsconfig.base.json LICENSE COMMERCIAL-LICENSE.md ./
COPY packages ./packages
COPY scripts/release-build.ts ./scripts/release-build.ts

RUN node scripts/release-build.ts /tmp/release \
  && mkdir -p /tmp/pack \
  && cd /tmp/release \
  && npm pack --silent --pack-destination /tmp/pack

FROM node:24-trixie-slim AS runtime

# Install browser, Xvfb, fonts, and PID 1 init before the baton package so code
# changes rebuild quickly from layer cache.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    chromium \
    fonts-noto-color-emoji \
    fonts-noto-core \
    tini \
    xvfb \
  && rm -rf /var/lib/apt/lists/*

COPY --from=builder /tmp/pack/*.tgz /tmp/pack/

RUN npm install -g --omit=dev --no-audit --no-fund /tmp/pack/*.tgz \
  && rm -rf /tmp/pack /root/.npm /tmp/npm-* \
  && mkdir -p /node_modules/@thirailabs \
  && ln -s /usr/local/lib/node_modules/@thirailabs/baton /node_modules/@thirailabs/baton \
  && ln -s /usr/local/lib/node_modules/@thirailabs/baton/node_modules/zod /node_modules/zod

ENV BATON_HOME=/data \
    BATON_HOST=0.0.0.0 \
    BATON_PORT=4700 \
    BATON_PACKAGE=/usr/local/lib/node_modules/@thirailabs/baton \
    BATON_OPEN=0 \
    BATON_CLOSE_BROWSERS_ON_STOP=1

RUN mkdir -p /data /automations \
  && chown node:node /data /automations \
  && chmod 0700 /data \
  && printf '%s\n' \
    '#!/usr/bin/env node' \
    'const port = process.env.BATON_PORT || 4700;' \
    'fetch(`http://127.0.0.1:${port}/api/health`).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1));' \
    > /usr/local/bin/baton-healthcheck \
  && chmod 0755 /usr/local/bin/baton-healthcheck

VOLUME ["/data"]

USER node
WORKDIR /data
EXPOSE 4700

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["baton-healthcheck"]

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["baton", "serve"]
