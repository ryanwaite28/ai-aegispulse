# syntax=docker/dockerfile:1
# aegispulse-tools (PROJECT.md §5.3, spec docs/specs/phase-09a-k8s-manifests.md): one small Node image for the pre-rollout
# Jobs no single runtime owns: RabbitMQ topology assertion (as aegis_topology) and bucket creation (as the object-store
# admin). Same build path as the Node services (pnpm deploy --prod), non-root, no package manager in the final stage, read-only
# root FS at run time (tsx caches under /tmp). Holds no secrets. Build from the repo root:
#   docker build -f deploy/docker/tools.Dockerfile --build-arg GIT_SHA=$(git rev-parse --short HEAD) -t aegispulse-tools:local .
# Run: <image> topology [--check] | <image> buckets
ARG NODE_IMAGE=node:24.22.3-alpine3.24

FROM ${NODE_IMAGE} AS build
RUN corepack enable
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile --filter "@aegispulse/cluster-jobs..." \
 && pnpm --filter "@aegispulse/cluster-jobs" deploy --prod --legacy /out \
 && rm -rf /out/src/*.test.ts
ARG GIT_SHA=dev
RUN printf '{"gitSha":"%s"}\n' "${GIT_SHA}" > /out/build-info.json

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
# scan:images (pipeline 112): fixable OS findings in the base image, and npm/corepack/yarn bundle vulnerable packages
# (tar, undici, brace-expansion). None is used at runtime (the entrypoint is node), so they are removed.
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
COPY --from=build /out /app
COPY deploy/docker/tools-entrypoint.sh /usr/local/bin/aegispulse-tools
# The image's "node" user, numeric so Kubernetes runAsNonRoot can verify it is not root.
USER 1000:1000
ENTRYPOINT ["/usr/local/bin/aegispulse-tools"]
