# syntax=docker/dockerfile:1

# Pinned to bookworm so the glibc here matches the torrential build stage
# and the libarchive runtime package is named `libarchive13` (trixie renames it to libarchive13t64).
FROM docker.io/library/node:lts-bookworm-slim AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
WORKDIR /app

## install exactly the pnpm version from package.json's packageManager field (Node 25+ no longer ships corepack)
COPY package.json ./
RUN PNPM_VERSION="$(node -p "require('./package.json').packageManager.split('@')[1].split('+')[0]")" \
    && npm install -g "pnpm@$PNPM_VERSION"

### INSTALL DEPS ONCE
FROM base AS deps
# Only the server and its Nuxt layer are in the container workspace.
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
COPY server/package.json ./server/
COPY libraries/base/package.json ./libraries/base/
RUN pnpm install --frozen-lockfile --ignore-scripts

### BUILD TORRENTIAL
# Bookworm-pinned to match the runtime image's glibc (a trixie build would not run on bookworm).
FROM docker.io/rustlang/rust:nightly-bookworm-slim AS rust-build
## libarchive-dev + pkg-config let libarchive3-sys link libarchive dynamically (glibc).
## protobuf-compiler is kept for parity (torrential's build.rs uses a vendored protoc).
RUN apt-get update && apt-get install -y --no-install-recommends \
    pkg-config \
    libarchive-dev \
    libssl-dev \
    protobuf-compiler \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY libraries ./libraries
COPY torrential ./torrential
COPY cli ./cli
ENV CARGO_TARGET_DIR=/build/target
RUN cargo build --locked --release --manifest-path ./torrential/Cargo.toml \
    && cargo build --locked --release --manifest-path ./cli/Cargo.toml

### CAS ENGINE REGRESSION TESTS (explicit CI target; not part of runtime)
FROM rust-build AS cas-tests
RUN cargo test --locked --manifest-path ./libraries/cas_install/Cargo.toml \
    && cargo test --locked --manifest-path ./libraries/droplet/Cargo.toml --all-features --lib \
    && cargo test --locked --manifest-path ./cli/Cargo.toml \
    && cargo test --locked --manifest-path ./torrential/Cargo.toml --lib

### BUILD APP
FROM deps AS build-system

ENV NODE_ENV=production
ENV NUXT_TELEMETRY_DISABLED=1

## git is available to build tools; pass the revision using BUILD_GIT_REF.
RUN apt-get update && apt-get install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/*

## Keep pnpm's workspace links from the dependency stage.
COPY . .


ARG BUILD_DROP_VERSION
ARG BUILD_GIT_REF=unknown

## build
RUN pnpm run --filter=drop postinstall && pnpm run --filter=drop build


# create run environment for Drop
FROM base AS run-system

ENV NODE_ENV=production
ENV NUXT_TELEMETRY_DISABLED=1

# RUN --mount=type=cache,target=/root/.yarn YARN_CACHE_FOLDER=/root/.yarn yarn add --network-timeout 1000000 --no-lockfile --ignore-scripts prisma@6.11.1
## runtime deps:
##  - libarchive13: torrential now links libarchive dynamically (glibc build)
##  - p7zip-full: provides the 7z CLI
##  - nginx: front-end proxy
##  - openssl + ca-certificates: required by Prisma's query engine on Debian
## pnpm itself is provided by npm (enabled in the base stage)
RUN apt-get update && apt-get install -y --no-install-recommends \
    libarchive13 \
    p7zip-full \
    nginx \
    openssl \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN pnpm install prisma@7.7.0 --global
# init prisma to download all required files
RUN pnpm prisma init

COPY --from=build-system /app/server/prisma.config.ts ./
COPY --from=build-system /app/server/.output ./app
COPY --from=build-system /app/server/prisma ./prisma
COPY --from=build-system /app/server/build ./startup
COPY --from=build-system /app/server/build/nginx.conf /nginx.conf
COPY --from=rust-build /build/target/release/torrential /usr/bin/
COPY --from=rust-build /build/target/release/downpour /usr/local/bin/
ENV DROP_DOWNPOUR_BIN=/usr/local/bin/downpour

ENV LIBRARY="/library"
ENV DATA="/data"
ENV NGINX_CONFIG="/nginx.conf"
# Nuxt's port
ENV PORT=4000

CMD ["sh", "/app/startup/launch.sh"]
