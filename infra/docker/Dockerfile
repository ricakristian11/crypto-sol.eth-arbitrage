# syntax=docker/dockerfile:1.7
# One image: the API serves the built dashboard from apps/web/dist.
# Build context must be the repository root:  docker build -f infra/docker/Dockerfile -t arb:local .

FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate
WORKDIR /app

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/core/package.json packages/core/
COPY packages/feeds/package.json packages/feeds/
COPY packages/llm/package.json packages/llm/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY infra/cdk/package.json infra/cdk/
COPY scripts/package.json scripts/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile

FROM deps AS build
COPY . .
RUN pnpm --filter @arb/web run build && pnpm --filter @arb/api run build
# prune to production deps of the api only
RUN pnpm --filter @arb/api deploy --prod --legacy /out/api \
 && cp -r apps/api/dist /out/api/dist \
 && mkdir -p /out/api/public && cp -r apps/web/dist/* /out/api/public/

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production PORT=8787 HOST=0.0.0.0 WEB_DIST=/app/public
RUN groupadd -r app && useradd -r -g app app
WORKDIR /app
COPY --from=build --chown=app:app /out/api /app
# writable location for optional JSONL history (HISTORY_DIR=/app/data); root fs is read-only in ECS
RUN mkdir -p /app/data && chown app:app /app/data
VOLUME ["/app/data"]
USER app
EXPOSE 8787
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
