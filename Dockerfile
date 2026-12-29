# syntax=docker/dockerfile:1
ARG BASE_IMAGE=ghcr.io/gaia-framework/base:1.17.0@sha256:19a92b70ac00b9fed186d2a747295b067ed0f47c8eff278362414b035e6f50d3

FROM scratch AS gaia-packages

FROM ${BASE_IMAGE} AS builder
WORKDIR /app
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 PUPPETEER_SKIP_DOWNLOAD=true
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates g++ make python3 \
    && rm -rf /var/lib/apt/lists/*
COPY package.json yarn.lock tsconfig.json .yarnrc.yml ./
COPY .yarn/releases ./.yarn/releases
COPY src ./src
COPY scripts/install-container-deps.ts ./scripts/
RUN --mount=type=bind,from=gaia-packages,target=/app/.gaia-packages \
    --mount=type=secret,id=npm_token,required=false \
    YARN_NPM_AUTH_TOKEN="$(cat /run/secrets/npm_token 2>/dev/null || true)" \
    node scripts/install-container-deps.ts
RUN node .yarn/releases/yarn-4.12.0.cjs build

FROM builder AS prod-deps
RUN --mount=type=bind,from=gaia-packages,target=/app/.gaia-packages \
    --mount=type=secret,id=npm_token,required=false \
    YARN_NPM_AUTH_TOKEN="$(cat /run/secrets/npm_token 2>/dev/null || true)" \
    node .yarn/releases/yarn-4.12.0.cjs workspaces focus --production

FROM ${BASE_IMAGE} AS self-hosted
WORKDIR /app
ENV NODE_ENV=production
RUN . /etc/os-release && test "$ID" = debian && test "$VERSION_CODENAME" = bookworm \
    && groupadd --gid 10001 gaia && useradd --uid 10001 --gid 10001 --create-home gaia \
    && mkdir -p /app/data /app/logs /app/tmp /var/lib/gaia-voice \
    && chown gaia:gaia /app/data /app/logs /app/tmp /var/lib/gaia-voice
ENV PATH="/app/node_modules/.bin:${PATH}"
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/build ./build
# The runtime user must be able to read public files even from a 077 checkout.
COPY --chmod=0444 package.json LICENSE config.yaml config.production.yaml ./
EXPOSE 3001

USER 10001:10001
ENV HOME=/home/gaia
RUN node build/openapi/metadata.js && gaia-backend --help
CMD ["node", "--expose-gc", "--import", "./build/telemetry/instrumentation.js", "build/index.js"]
