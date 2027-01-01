FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY scripts/build.mjs ./scripts/build.mjs
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
WORKDIR /app
LABEL org.opencontainers.image.source="https://github.com/zckyachmd/immich-album-downloader" \
      org.opencontainers.image.title="Immich Album Downloader" \
      org.opencontainers.image.description="Read-only Immich album downloader" \
      org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production \
    DEFAULT_OUTPUT=/downloads \
    IMMICH_CONFIG_DIR=/state/config \
    IMMICH_STATE_DIR=/state/download-state \
    IMMICH_CACHE_DIR=/state/cache
RUN install -d -m 0700 -o node -g node /downloads /state /state/config /state/download-state /state/cache
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json ./
USER node
ENTRYPOINT ["node", "dist/main.js"]
