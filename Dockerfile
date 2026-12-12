FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS workspace
# The pinned Bun image predates Debian security updates required by all services.
RUN apt-get -o APT::Update::Error-Mode=any update \
    && DEBIAN_FRONTEND=noninteractive apt-get -y --no-install-recommends --with-new-pkgs upgrade \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json bun.lock ./
COPY apps/web/package.json ./apps/web/
COPY apps/website/package.json ./apps/website/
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
RUN mkdir -p /kick-data && chown bun:bun /kick-data

FROM workspace AS worker
USER bun
WORKDIR /app/packages/core
CMD ["bun", "src/main.ts"]

FROM workspace AS web
RUN bun run --cwd apps/web build && chown -R bun:bun /app/apps/web/.next
USER bun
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
           && bun --bun run --cwd packages/core playwright install --with-deps chromium; \
       fi \
    && rm -rf /var/lib/apt/lists/*
COPY docker/virtual-start.sh ./docker/virtual-start.sh
USER bun
WORKDIR /app/packages/core
CMD ["/bin/sh", "/app/docker/virtual-start.sh"]
