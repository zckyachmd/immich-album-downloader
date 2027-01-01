FROM node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:26-slim
WORKDIR /app
ENV NODE_ENV=production \
    DEFAULT_OUTPUT=/downloads \
    IMMICH_CONFIG_DIR=/state/config \
    IMMICH_STATE_DIR=/state/download-state \
    IMMICH_CACHE_DIR=/state/cache
RUN mkdir -p /downloads /state/config /state/download-state /state/cache && \
    chown -R node:node /downloads /state && chmod 700 /state /state/config /state/download-state /state/cache
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/package.json ./
USER node
ENTRYPOINT ["node", "dist/main.js"]
CMD []
