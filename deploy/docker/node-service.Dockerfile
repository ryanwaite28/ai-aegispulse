# syntax=docker/dockerfile:1
# Node service image (PROJECT.md §5.4, NFR-15): multi-stage, non-root, read-only root FS at runtime (writable /tmp only),
# no package manager or build tooling in the final stage. Build from the repo root:
#   docker build -f deploy/docker/node-service.Dockerfile --build-arg SERVICE=ingestion --build-arg GIT_SHA=$(git rev-parse --short HEAD) .
ARG NODE_IMAGE=node:24.22.3-alpine3.24

FROM ${NODE_IMAGE} AS build
ARG SERVICE
RUN test -n "${SERVICE}" && corepack enable
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile --filter "@aegispulse/${SERVICE}..." \
 && pnpm --filter "@aegispulse/${SERVICE}..." run build \
 && pnpm --filter "@aegispulse/${SERVICE}" deploy --prod --legacy /out
ARG GIT_SHA=dev
RUN printf '{"gitSha":"%s"}\n' "${GIT_SHA}" > /out/build-info.json

FROM ${NODE_IMAGE}
ARG MAX_OLD_SPACE_MB=288
# scan:images (pipeline 112): fixable OS findings in the base image, and npm/corepack/yarn bundle vulnerable packages
# (tar, undici, brace-expansion). None is used at runtime (the entrypoint is node), so they are removed.
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
ENV NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=${MAX_OLD_SPACE_MB}"
WORKDIR /app
COPY --from=build /out /app
# The image's "node" user, numeric so Kubernetes runAsNonRoot can verify it is not root.
USER 1000:1000
ENTRYPOINT ["node", "--import", "@aegispulse/ts-platform/telemetry/register", "dist/main.js"]
