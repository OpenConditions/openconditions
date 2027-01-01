# syntax=docker/dockerfile:1.29
#
# OpenConditions ingest service image.
#
# IMPORTANT: the build context MUST be the repo root — this Dockerfile reaches
# outside its own directory for the workspace manifests + lockfile and the
# @openconditions/* source it bundles. Build from the repo root:
#
#   docker build -t openconditions-ingest -f services/ingest/Dockerfile .
#
# Runtime is one esbuild bundle and its importers: tsup inlines @openconditions/*
# + drizzle-orm (see services/ingest/tsup.config.ts), copies the migrations to
# dist/drizzle and builds the importer release the image carries into dist: the
# feed readers, each a file the service runs in a child process, the catalogue,
# and release.json, which names every byte of both. What holds the readers on Linux
# is the image's own and lies apart from the release, in dist/launchers. That and the
# native importers are built by a stage of their own.

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS base
# Read the pnpm version from the repo root package.json so lockfile resolution
# stays reproducible across local and CI Docker builds.
COPY package.json /tmp/package.json
# Node images no longer bundle Corepack.
RUN npm install --global corepack@0.37.0 \
    && corepack enable \
    && corepack prepare "$(node -e "console.log(require('/tmp/package.json').packageManager)")" --activate \
    && pnpm --version
ENV HUSKY=0

# The native importers, for both platforms whatever the image is for, so that an
# image for either carries the same release. They link no library of the image they
# run in and are cross-compiled, so the build machine's own CPU compiles them.
FROM --platform=$BUILDPLATFORM rust:1.91.1-bookworm@sha256:c1e5f19e773b7878c3f7a805dd00a495e747acbdc76fb2337a4ebf0418896b33 AS native-importers
WORKDIR /importers
# The toolchain is the image's; importers/rust-toolchain.toml names the same.
ENV RUSTUP_TOOLCHAIN=1.91.1
RUN rustup target add aarch64-unknown-linux-musl x86_64-unknown-linux-musl
COPY importers/ ./
RUN ./build.sh linux-arm64-static linux-x64-static

FROM base AS manifests
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/datex2/package.json packages/datex2/
COPY packages/ocpi/package.json packages/ocpi/
COPY packages/importer-contract/package.json packages/importer-contract/
COPY packages/ingest-framework/package.json packages/ingest-framework/
COPY packages/road-network/package.json packages/road-network/
COPY packages/roads/package.json packages/roads/
COPY packages/fuel/package.json packages/fuel/
COPY packages/parking/package.json packages/parking/
COPY packages/charging/package.json packages/charging/
COPY packages/cameras/package.json packages/cameras/
COPY packages/hazards/package.json packages/hazards/
COPY packages/weather/package.json packages/weather/
COPY packages/vehicles/package.json packages/vehicles/
COPY packages/border/package.json packages/border/
COPY packages/publishers/package.json packages/publishers/
COPY packages/openlr/package.json packages/openlr/
COPY packages/storage/package.json packages/storage/
COPY packages/model/package.json packages/model/
COPY packages/model-border/package.json packages/model-border/
COPY packages/model-charging/package.json packages/model-charging/
COPY packages/model-facilities/package.json packages/model-facilities/
COPY packages/model-fuel/package.json packages/model-fuel/
COPY packages/model-hazards/package.json packages/model-hazards/
COPY packages/model-maritime/package.json packages/model-maritime/
COPY packages/model-parking/package.json packages/model-parking/
COPY packages/model-registry/package.json packages/model-registry/
COPY packages/model-roads/package.json packages/model-roads/
COPY packages/model-vehicles/package.json packages/model-vehicles/
COPY packages/model-weather/package.json packages/model-weather/
COPY services/ingest/package.json services/ingest/

# Production runtime dependencies only (fastify, postgres, croner, impit —
# everything else is bundled into dist).
FROM manifests AS prod-deps
RUN pnpm install --filter @openconditions/ingest... --frozen-lockfile --prod --ignore-scripts

# Build the bundle (needs dev deps + the workspace package sources, which tsup
# resolves through each package's built dist — turbo builds them in order).
FROM manifests AS builder
COPY tsconfig.base.json ./
RUN pnpm install --filter @openconditions/ingest... --frozen-lockfile --ignore-scripts

COPY tsconfig.base.json turbo.json ./
COPY packages/core/ packages/core/
COPY packages/datex2/ packages/datex2/
COPY packages/ocpi/ packages/ocpi/
COPY packages/importer-contract/ packages/importer-contract/
COPY packages/ingest-framework/ packages/ingest-framework/
COPY packages/road-network/ packages/road-network/
COPY packages/roads/ packages/roads/
COPY packages/fuel/ packages/fuel/
COPY packages/parking/ packages/parking/
COPY packages/charging/ packages/charging/
COPY packages/cameras/ packages/cameras/
COPY packages/hazards/ packages/hazards/
COPY packages/weather/ packages/weather/
COPY packages/vehicles/ packages/vehicles/
COPY packages/border/ packages/border/
COPY packages/publishers/ packages/publishers/
COPY packages/openlr/ packages/openlr/
COPY packages/storage/ packages/storage/
COPY packages/model/ packages/model/
COPY packages/model-border/ packages/model-border/
COPY packages/model-charging/ packages/model-charging/
COPY packages/model-facilities/ packages/model-facilities/
COPY packages/model-fuel/ packages/model-fuel/
COPY packages/model-hazards/ packages/model-hazards/
COPY packages/model-maritime/ packages/model-maritime/
COPY packages/model-parking/ packages/model-parking/
COPY packages/model-registry/ packages/model-registry/
COPY packages/model-roads/ packages/model-roads/
COPY packages/model-vehicles/ packages/model-vehicles/
COPY packages/model-weather/ packages/model-weather/
COPY services/ingest/ services/ingest/
# What the release is built from beside the sources: the feed catalogue, and the
# native importers with the toolchain they were built by. It names the commit too,
# where the build says which one it is.
COPY feeds/ feeds/
COPY importers/rust-toolchain.toml importers/
COPY --from=native-importers /importers/dist/ importers/dist/
ENV OPENCONDITIONS_NATIVE_IMPORTERS=required
ARG OPENCONDITIONS_SOURCE_COMMIT=
ENV OPENCONDITIONS_SOURCE_COMMIT=$OPENCONDITIONS_SOURCE_COMMIT
# `...` builds the ingest's workspace dependencies first (topological), so tsup
# can inline their freshly built dist into the bundle.
RUN pnpm --filter @openconditions/ingest... build

# osmium-tool, built from source — it is not packaged for Alpine (see
# docs/plans/conditions/pbf-extract-source-design.md §3.1). Multi-stage so only
# the tiny binary + its shared libs reach the runtime image. Pinned to git tags;
# bump on a base-image change. Validated to build + run on musl (osmium 1.19.1).
FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS osmium-build
RUN apk add --no-cache cmake make g++ git boost-dev expat-dev bzip2-dev zlib-dev lz4-dev nlohmann-json
RUN git clone --depth 1 -b v1.8.2 https://github.com/mapbox/protozero /src/protozero \
 && git clone --depth 1 -b v2.23.1 https://github.com/osmcode/libosmium /src/libosmium \
 && git clone --depth 1 -b v1.19.1 https://github.com/osmcode/osmium-tool /src/osmium-tool
RUN cmake -S /src/osmium-tool -B /build -DCMAKE_BUILD_TYPE=Release \
      -DOSMIUM_INCLUDE_DIR=/src/libosmium/include \
      -DPROTOZERO_INCLUDE_DIR=/src/protozero/include \
 && cmake --build /build -j"$(nproc)"

# Production image.
FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runner
WORKDIR /app

# Apply Alpine security fixes that landed after the immutable base was published.
# curl backs the healthcheck; tini reaps it; the rest are osmium's runtime
# shared libs (boost::program_options is NOT header-only; the lib is `libbz2`,
# not the `bzip2` CLI). Package managers are build-time tools, so omit them
# from the production attack surface.
RUN apk upgrade --no-cache \
    && apk add --no-cache curl tini libstdc++ expat libbz2 zlib lz4-libs boost-program_options \
    && rm -rf /usr/local/lib/node_modules/npm \
               /usr/local/lib/node_modules/corepack \
               /usr/local/bin/npm \
               /usr/local/bin/npx \
               /usr/local/bin/corepack \
               /opt/yarn-v1.22.22 \
               /usr/local/bin/yarn \
               /usr/local/bin/yarnpkg

# The PBF-extract OSM source (pbfExtractSource) shells out to osmium; smoke-check
# the binary at build time so a broken/incompatible build fails CI, not prod.
COPY --from=osmium-build /build/src/osmium /usr/local/bin/osmium
RUN osmium --version

ENV NODE_ENV=production
ENV PORT=4100
ENV HOST=0.0.0.0
# Bounds the V8 old space at 50% of the container's memory limit (Node reads the
# cgroup limit), so it follows the container's limit: 4096 MB under the 8g in
# service.json. The importers' heaps take up to 35% beside it, all of them
# together, and the rest is the off-heap headroom (fetch buffers, gunzip, zstd,
# the young generations): every heap full at once still fits the limit. The
# records of a national charging register (IRVE, BNetzA, NDW, OCPDB) take
# several hundred MB of the service's heap from their decode to their write.
# Operators can override via env.
ENV NODE_OPTIONS="--max-old-space-size-percentage=50 --heapsnapshot-signal=SIGUSR2"

# Runtime externals (fastify, postgres, croner, impit) resolved from the workspace
# node_modules; everything else is inlined in dist.
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/services/ingest/node_modules ./services/ingest/node_modules
COPY --from=builder /app/services/ingest/dist ./services/ingest/dist
COPY services/ingest/package.json ./services/ingest/

# Run as a dedicated non-root user that can change nothing of the image: its code,
# its release and the trust root stay root's. It writes only under /data (the raw
# and nightly archives, the importers of other releases), where service.json mounts
# its volume; a fresh volume takes this directory's owner.
RUN addgroup --system --gid 1001 ingest \
    && adduser --system --uid 1001 --ingroup ingest ingest \
    && mkdir -p /data \
    && chown ingest:ingest /data
USER ingest:ingest

WORKDIR /app/services/ingest
EXPOSE 4100
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD curl -fsS "http://localhost:${PORT}/status" -o /dev/null || exit 1

LABEL org.opencontainers.image.title="OpenConditions ingest" \
      org.opencontainers.image.description="Fetch → parse → atomic PostGIS swap for road-condition observations." \
      org.opencontainers.image.source="https://github.com/openconditions/openconditions" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later"

# Docker kills a healthcheck that times out but leaves its process for PID 1
# to reap, which node never does; tini as PID 1 reaps it and forwards signals.
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/index.js"]
