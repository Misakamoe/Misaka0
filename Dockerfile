# syntax=docker/dockerfile:1

FROM node:24.22.2-bookworm-slim AS build
WORKDIR /app
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean && \
    apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev
COPY package.json package-lock.json ./
COPY webui/package.json webui/package.json
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src src
COPY shared shared
COPY scripts scripts
COPY webui/index.html webui/tsconfig.json webui/vite.config.ts ./webui/
COPY webui/src webui/src
ARG TARGETARCH
RUN npm run build && ([ "$TARGETARCH" != "amd64" ] || npm run verify:sandbox)

FROM node:24.22.2-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
COPY webui/package.json webui/package.json
# Remove dev roots so type-only peers are omittable; retain optional native codecs.
RUN --mount=type=cache,target=/root/.npm \
    npm pkg delete devDependencies && npm ci --omit=dev --omit=peer --workspaces=false --ignore-scripts

FROM node:24.22.2-bookworm-slim AS runtime
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean && \
    apt-get update && apt-get install -y --no-install-recommends ffmpeg
ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    MALLOC_ARENA_MAX=2 \
    MALLOC_TRIM_THRESHOLD_=131072
WORKDIR /app
COPY --from=dependencies --chown=root:root /app/node_modules ./node_modules
COPY --chown=root:root package.json LICENSE ./
COPY --from=build --chown=root:root /app/dist ./dist
COPY --from=build --chown=root:root /app/webui/dist ./webui/dist
RUN mkdir -p /app/data/misaka && chown node:node /app/data/misaka && chmod 700 /app/data/misaka
USER node
EXPOSE 8080
CMD ["node", "--expose-gc", "dist/src/index.js"]
