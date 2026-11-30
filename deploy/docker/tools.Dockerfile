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
WORKDIR /app
COPY --from=build /out /app
COPY deploy/docker/tools-entrypoint.sh /usr/local/bin/aegispulse-tools
# The image's "node" user, numeric so Kubernetes runAsNonRoot can verify it is not root.
USER 1000:1000
ENTRYPOINT ["/usr/local/bin/aegispulse-tools"]
