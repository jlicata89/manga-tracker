FROM node:24-bookworm-slim AS base
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package*.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/comicinfo/package.json packages/comicinfo/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/library/package.json packages/library/package.json
COPY packages/matching/package.json packages/matching/package.json
COPY packages/providers/package.json packages/providers/package.json
RUN npm ci --no-audit --no-fund
COPY --chown=node:node . .
USER node
FROM base AS service
CMD ["npm","run","api"]
FROM base AS web
RUN npm run build
ENV NODE_ENV=production
CMD ["npm","start","-w","@manga/web"]
