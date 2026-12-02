# syntax=docker/dockerfile:1
#
# Production image for the Interakt backend (Next.js 16).
#
# One image serves two roles in a deployment:
#   • app container       → `next start` run by node     (default CMD below)
#   • migration init job  → `node scripts/db-migrate.js apply \
#                            && node scripts/db-migrate-analytics.js apply`
#     (override the command in your orchestrator; runs to completion, then exits)
#
# We intentionally use `next start` (not `output: 'standalone'`): the migration
# scripts run via tsx and need drizzle-orm/postgres/pg-connection-string/dotenv
# at runtime, which a standalone trace would not reliably include. Instances are
# long-lived, so the slightly larger image is a non-issue.

ARG NODE_IMAGE=node:24-bookworm-slim

############################
# Base
############################
FROM ${NODE_IMAGE} AS base
ENV NEXT_TELEMETRY_DISABLED=1
WORKDIR /app

############################
# Dependencies (full — needed to build)
############################
FROM base AS deps
# .npmrc sets legacy-peer-deps, as in CI and local installs; without it npm ci
# stops on peer ranges some dependencies haven't widened yet.
COPY package.json package-lock.json .npmrc ./
COPY widgets/package.json widgets/package-lock.json ./widgets/
RUN npm ci
RUN npm --prefix widgets ci

############################
# Builder
############################
FROM base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/widgets/node_modules ./widgets/node_modules
COPY . .
# `next build`. Next sets NEXT_PHASE=phase-production-build, which makes
# config/index.ts skip env validation, so the build needs no live secrets.
# The `prebuild` script (re)builds the embeddable widgets first.
RUN npm run build

############################
# Production deps (+ tsx for the migration scripts)
############################
FROM base AS prod-deps
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev \
 && npm install --no-save tsx@^4 \
 && npm cache clean --force

############################
# Runner
############################
FROM base AS runner
ENV NODE_ENV=production
ENV PORT=3000

# Run as non-root
RUN groupadd --system --gid 1001 nodejs \
 && useradd --system --uid 1001 --gid nodejs nextjs

# Lean production node_modules (+ tsx) — used by both `next start` and migrations
COPY --from=prod-deps /app/node_modules ./node_modules

# Built application
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/public ./public
COPY --from=builder /app/next.config.ts ./next.config.ts
COPY --from=builder /app/package.json ./package.json

# Assets read from the filesystem at runtime via process.cwd() — must be in the
# image or they ENOENT:
#  - src/content/docs        → in-app Read drawer, /docs route, docs seeder
#  - src/features/chat/prompts → chat / summary / custom-instruction prompts
COPY --from=builder /app/src/content ./src/content
COPY --from=builder /app/src/features/chat/prompts ./src/features/chat/prompts

# Migration tooling (run standalone via tsx, independent of the Next.js server)
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/db ./db
COPY --from=builder /app/drizzle.config.ts ./drizzle.config.ts
COPY --from=builder /app/tsconfig.json ./tsconfig.json

# setup/ supplies the local-dev admin-seed YAML path. In managed deployments the
# admin is seeded from SETUP_ADMIN_* env vars instead; the dir is harmless here.
COPY --from=builder /app/setup ./setup

# Next.js writes its runtime cache (image optimization, fetch cache) under
# .next/cache. The copied .next is root-owned, so the non-root runtime user can't
# create it → EACCES. Pre-create + hand it to nextjs.
RUN mkdir -p /app/.next/cache && chown -R nextjs:nodejs /app/.next/cache

USER nextjs
EXPOSE 3000

# Node itself is the container's main process, so `docker stop` / a deploy's SIGTERM reaches the
# app's shutdown handler (src/shared/setup/graceful-shutdown.ts), which saves queued analytics and
# stops the job queue before exiting. Through `npm run start` the signal stops at npm's shell.
# NEXT_MANUAL_SIG_HANDLE leaves the signal to that handler instead of Next.js exiting at once.
ENV NEXT_MANUAL_SIG_HANDLE=true
# Which build this is, shown on the admin Health page: the build passes the app commit and the
# build time (--build-arg GIT_SHA=$(git rev-parse HEAD) --build-arg BUILD_TIME=$(date -u +%Y-%m-%dT%H:%M:%SZ)).
# Last, so a new commit doesn't invalidate the layers above. Without them the page says "unknown build".
ARG GIT_SHA=""
ARG BUILD_TIME=""
ENV INTERAKT_GIT_SHA=$GIT_SHA \
    INTERAKT_BUILD_TIME=$BUILD_TIME
CMD ["node", "node_modules/next/dist/bin/next", "start"]
