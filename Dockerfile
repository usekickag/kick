FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS bun

FROM node:25-bookworm-slim@sha256:81db02c4b671288a03915da9534dbd54f96d0e7c24d80ccc54f5b36b2e684370 AS workspace
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY package.json bun.lock ./
COPY apps/web/package.json ./apps/web/
COPY packages/core/package.json ./packages/core/
COPY packages/ui/package.json ./packages/ui/
ARG KICK_INSTALL_WORKSPACE=
RUN --mount=type=cache,target=/root/.bun/install/cache \
    if [ -n "$KICK_INSTALL_WORKSPACE" ]; then \
      bun install --frozen-lockfile --ignore-scripts --filter "$KICK_INSTALL_WORKSPACE"; \
    else \
      bun install --frozen-lockfile --ignore-scripts; \
    fi
COPY apps/web ./apps/web
COPY packages/core ./packages/core
COPY packages/ui ./packages/ui
RUN mkdir -p /kick-data && chown node:node /kick-data

FROM workspace AS worker
USER node
WORKDIR /app/packages/core
CMD ["node", "src/main.ts"]

FROM workspace AS web
RUN bun run --cwd apps/web build && chown -R node:node /app/apps/web/.next
USER node
WORKDIR /app/apps/web
CMD ["bun", "run", "start", "--hostname", "0.0.0.0"]

FROM workspace AS virtual
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ARG KICK_VIRTUAL_SYSTEM_CHROMIUM=0
RUN apt-get update \
    && if [ "$KICK_VIRTUAL_SYSTEM_CHROMIUM" = "1" ]; then \
         apt-get install --yes --no-install-recommends xvfb openbox ca-certificates chromium fonts-liberation; \
       else \
         apt-get install --yes --no-install-recommends xvfb openbox ca-certificates \
           && bun run --cwd packages/core playwright install --with-deps chromium; \
       fi \
    && rm -rf /var/lib/apt/lists/*
COPY docker/virtual-start.sh ./docker/virtual-start.sh
USER node
WORKDIR /app/packages/core
CMD ["/bin/sh", "/app/docker/virtual-start.sh"]
