# syntax=docker/dockerfile:1

FROM node:24.22.2-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY webui/package.json webui/package.json
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src src
COPY shared shared
COPY webui/index.html webui/tsconfig.json webui/vite.config.ts ./webui/
COPY webui/src webui/src
RUN npm run build

FROM node:24.22.2-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
COPY webui/package.json webui/package.json
RUN --mount=type=cache,target=/root/.npm \
    npm pkg delete devDependencies && npm ci --omit=dev --omit=peer --workspaces=false --ignore-scripts && \
    find node_modules -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.cts' -o -name '*.d.mts' -o -name '*.md' \) -delete && \
    find node_modules -type d \( -name test -o -name tests -o -name __tests__ \) -prune -exec rm -rf '{}' +

FROM debian:bookworm-slim AS runtime
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends ca-certificates ffmpeg tzdata && \
    rm -rf /var/lib/apt/lists/*
COPY --from=build /usr/local/bin/node /usr/local/bin/node
ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    MALLOC_ARENA_MAX=2 \
    MALLOC_TRIM_THRESHOLD_=131072
WORKDIR /app
RUN groupadd --gid 1000 node && useradd --uid 1000 --gid node --shell /usr/sbin/nologin --create-home node
COPY --from=dependencies --chown=root:root /app/node_modules ./node_modules
COPY --chown=root:root package.json LICENSE ./
COPY --from=build --chown=root:root /app/dist ./dist
COPY --from=build --chown=root:root /app/webui/dist ./webui/dist
RUN mkdir -p /app/data/misaka && chown node:node /app/data/misaka && chmod 700 /app/data/misaka
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=45s --retries=3 CMD ["node", "-e", "if(process.env.MISAKA_WEB_ENABLED==='true'){fetch('http://127.0.0.1:'+(process.env.MISAKA_WEB_PORT||8080)+'/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))}else{try{process.kill(1,0)}catch{process.exit(1)} }"]
CMD ["node", "--expose-gc", "dist/src/index.js"]
