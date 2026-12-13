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
RUN mkdir -p /kick-data && chown bun:bun /kick-data

# Keep the native TypeScript compiler and the website's tooling out of runtime images.
FROM workspace AS web-build
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --ignore-scripts --filter @kick/web --filter @kick/ui --filter @kick/core
COPY apps/web ./apps/web
COPY packages/core ./packages/core
COPY packages/ui ./packages/ui
RUN bun run --cwd apps/web build

FROM workspace AS core
ARG KICK_INSTALL_WORKSPACE=@kick/core
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --ignore-scripts --production --filter "$KICK_INSTALL_WORKSPACE"
COPY packages/core/src ./packages/core/src

FROM core AS worker
USER bun
WORKDIR /app/packages/core
CMD ["bun", "src/main.ts"]

FROM workspace AS web
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --ignore-scripts --production --filter @kick/web --filter @kick/ui
COPY --from=web-build --chown=bun:bun /app/apps/web/.next ./apps/web/.next
COPY apps/web/public ./apps/web/public
USER bun
WORKDIR /app/apps/web
CMD ["bun", "run", "start", "--hostname", "0.0.0.0"]

FROM core AS virtual
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ARG KICK_VIRTUAL_SYSTEM_CHROMIUM=0
RUN apt-get update \
    && if [ "$KICK_VIRTUAL_SYSTEM_CHROMIUM" = "1" ]; then \
         apt-get install --yes --no-install-recommends xvfb openbox ca-certificates chromium fonts-liberation; \
       else \
         apt-get install --yes --no-install-recommends xvfb openbox ca-certificates \
           && bun --bun run --cwd packages/core playwright install --with-deps --no-shell chromium; \
       fi \
    && rm -rf /var/lib/apt/lists/*
COPY docker/virtual-start.sh ./docker/virtual-start.sh
USER bun
WORKDIR /app/packages/core
CMD ["/bin/sh", "/app/docker/virtual-start.sh"]
