# One image. The migration and dashboard containers override the default
# server command. See docker-compose.yml.

FROM node:26.14.0-alpine AS base
ENV NEXT_TELEMETRY_DISABLED=1 \
    TURBO_TELEMETRY_DISABLED=1 \
    CI=true
# Node 26 has no corepack, so pnpm comes from npm at the pinned version.
RUN npm install --global pnpm@12.26.0
WORKDIR /repo

FROM base AS build
# Manifests first, so the install layer is reused when only source changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/dashboard/package.json apps/dashboard/
COPY apps/mcp/package.json apps/mcp/
COPY packages/api-client/package.json packages/api-client/
COPY packages/core/package.json packages/core/
COPY packages/web/package.json packages/web/
COPY packages/node/package.json packages/node/
COPY packages/cli/package.json packages/cli/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build
# The server with its production dependencies only, as a folder that runs alone.
RUN pnpm --filter @folkstats/server deploy --prod --legacy /out/server

FROM node:26.14.0-alpine AS runtime
# The commit is stamped here, last, so a new commit reuses every layer above.
ARG METRICS_COMMIT=unknown
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    METRICS_COMMIT=${METRICS_COMMIT}
WORKDIR /app
COPY --from=build --chown=node:node /out/server /app/server
# Only the standalone migration history belongs in the runtime image.
COPY --from=build --chown=node:node /repo/db/migrations /app/server/db/migrations
COPY --from=build --chown=node:node /repo/apps/dashboard/.next/standalone /app/dashboard
COPY --from=build --chown=node:node /repo/apps/dashboard/.next/static /app/dashboard/apps/dashboard/.next/static
# Next.js standalone leaves public out. The health check asks for a file in it.
COPY --from=build --chown=node:node /repo/apps/dashboard/public /app/dashboard/apps/dashboard/public
# The base image provides the non-root user "node".
USER node
WORKDIR /app/server
EXPOSE 3210
CMD ["node", "dist/main.js"]
