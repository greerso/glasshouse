# node:22.24.0-bookworm-slim linux/amd64 (thinkstation is x86_64).
# Pinned on first thinkstation pull the same way pgsync/Dockerfile does.
FROM node:22.24.0-bookworm-slim@sha256:3f85f6ebae3420802287ac84c5d8f12390b5b594d1348c23940151ea59a2e3e6 AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
COPY src ./src
RUN npm ci && npm run build && npm prune --omit=dev

FROM node:22.24.0-bookworm-slim@sha256:3f85f6ebae3420802287ac84c5d8f12390b5b594d1348c23940151ea59a2e3e6
WORKDIR /app
ENV NODE_ENV=production
RUN apt-get update \
    && apt-get install -y --no-install-recommends poppler-utils \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json ./
# Host checkout is NFS with 0660 ACLs; USER node must be able to read the tree.
RUN chmod -R a+rX /app
USER node
CMD ["node", "dist/index.js"]
