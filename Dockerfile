# syntax=docker/dockerfile:1
ARG BASE_IMAGE=gaia-base-${TARGETARCH}

# Framework v1.9.0 only published an AMD64 image. Build its matching ARM64
# stage from docker/Dockerfile.base at 2ced70243d724969b40666a38813cd4be49566e4.
# Replace both stages with a single pinned index at the next multi-platform release.
ARG NODE_IMAGE=node:24.23.0-bookworm-slim
ARG DENO_IMAGE=denoland/deno:bin-2.7.4

FROM scratch AS npm-distribution
ADD --checksum=sha256:ee5fc68e724c4bdba38db9d96d9c661d4e736e4be7001ae44d2fbbaa52159514 https://registry.npmjs.org/npm/-/npm-11.21.3.tgz /npm.tgz

FROM ${DENO_IMAGE} AS deno

FROM ${NODE_IMAGE} AS gaia-base-arm64
ARG YTDLP_VERSION=2026.8.19
RUN --mount=from=npm-distribution,source=/npm.tgz,target=/tmp/npm.tgz \
    rm -rf /usr/local/lib/node_modules/npm && mkdir /usr/local/lib/node_modules/npm && \
    tar -xzf /tmp/npm.tgz -C /usr/local/lib/node_modules/npm --strip-components=1 && \
    test "$(npm --version)" = 11.21.3

# Shared browser, media and native runtime dependencies for backend applications.
RUN apt-get -o APT::Update::Error-Mode=any update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
    attr \
    ca-certificates \
    chromium \
    ffmpeg \
    fonts-freefont-ttf \
    libasound2 \
    libfreetype6 \
    libgcc-s1 \
    libharfbuzz0b \
    libnss3 \
    libstdc++6 \
    openssl \
    util-linux \
    python3-venv \
    && rm -rf /var/lib/apt/lists/*

# Bookworm's packaged yt-dlp predates the release used by the previous base image.
RUN python3 -m venv /opt/yt-dlp \
    && /opt/yt-dlp/bin/pip install --no-cache-dir --upgrade "setuptools>=78.1.1" \
    && /opt/yt-dlp/bin/pip install --no-cache-dir "yt-dlp[default]==${YTDLP_VERSION}" "SecretStorage==3.5.0" \
    && ln -s /opt/yt-dlp/bin/yt-dlp /usr/local/bin/yt-dlp

COPY --from=deno /deno /usr/local/bin/deno

ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    PUPPETEER_SKIP_DOWNLOAD=true \
    CHROME_BIN=/usr/bin/chromium \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium

FROM ghcr.io/gaia-framework/base:1.9.0@sha256:7add340952e5b159315526e74a4df42c5f7960f5256711dcfad9b9d3e2361c5c AS gaia-base-amd64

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
RUN . /etc/os-release && test "$ID" = debian && test "$VERSION_CODENAME" = bookworm
RUN groupadd --gid 10001 gaia && useradd --uid 10001 --gid 10001 --create-home gaia \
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
