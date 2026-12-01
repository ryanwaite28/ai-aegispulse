#!/bin/sh
# PROJECT.md §9.2 build:images, ADR-0022: build and push one application image with kaniko (maintained fork
# osscontainertools/kaniko, -debug image: BusyBox sh, no bash) in the unprivileged runner pod. kaniko unpacks and runs
# each step in its own container filesystem and needs no mount syscalls, so it works under the nodes' default AppArmor
# profile (buildah did not: pipeline 81, "mount … permission denied").
#   ci/build.sh <name>            names and build args: ci/images.tsv (same Dockerfiles/args as deploy/compose)
# BUILD_PUSH=0 builds and checks without pushing (no registry credentials needed).
# Env (GitLab predefined): CI_REGISTRY, CI_REGISTRY_USER, CI_REGISTRY_PASSWORD, CI_REGISTRY_IMAGE, CI_COMMIT_SHORT_SHA.
# Pushes $CI_REGISTRY_IMAGE/<name>:<short sha>; digest → ci-out/digests/<name> (deploy pins @sha256).
# NFR-15: every compressed layer must stay < 95 MB (Cloudflare caps a request at 100 MB); the image tarball kaniko writes
# before pushing is checked, so an oversized layer is named even when the push itself is rejected.
set -eu
cd "$(dirname "$0")/.."
name="${1:-}"
row="$(awk -F'\t' -v n="$name" '!/^#/ && $1 == n' ci/images.tsv)"
if [ -z "$name" ] || [ -z "$row" ]; then echo "usage: $0 <name from ci/images.tsv>" >&2; exit 2; fi
dockerfile="$(printf '%s\n' "$row" | cut -f2)"
args="$(printf '%s\n' "$row" | cut -f3)"
sha="${CI_COMMIT_SHORT_SHA:?}"
push="${BUILD_PUSH:-1}"
if [ "$push" = 1 ]; then : "${CI_REGISTRY:?}" "${CI_REGISTRY_USER:?}" "${CI_REGISTRY_PASSWORD:?}"; fi
: "${CI_REGISTRY_IMAGE:?}"
limit=$((95 * 1000 * 1000))

# Phase 10c plan (ci/lib/plan_images.py, job plan:images): reuse an identical image already in the registry, or build
# and also tag it src-<content key>. Without a plan (local run) the image is simply built.
decision=""; key=""
if [ -f "ci-out/plan/$name" ]; then read -r decision a b < "ci-out/plan/$name"; fi
if [ "$decision" = reuse ]; then
  mkdir -p ci-out/digests
  printf '%s\n' "$a" > "ci-out/digests/$name"
  echo "reuse $name: inputs unchanged (src-$(printf '%.12s' "$b")), digest $a; nothing built or uploaded"
  exit 0
fi
[ "$decision" = build ] && key="$a"
# kaniko unpacks base images over / and keeps only /kaniko and mounted volumes: temp files live under /kaniko.
work="$(mktemp -d /kaniko/aegis-build.XXXXXX)"
trap 'rm -rf "$work"' EXIT

# Registry credentials for kaniko only, in a 0600 file in the job's temp dir; never echoed.
export DOCKER_CONFIG="$work/docker"
mkdir -p "$DOCKER_CONFIG"
umask 077
[ "$push" = 1 ] && auth="$(printf '%s:%s' "$CI_REGISTRY_USER" "$CI_REGISTRY_PASSWORD" | base64 | tr -d '\n')"
[ "$push" = 1 ] && printf '{"auths":{"%s":{"auth":"%s"}}}' "$CI_REGISTRY" "$auth" > "$DOCKER_CONFIG/config.json"
umask 022

set -- --context "dir://$PWD" --dockerfile "$PWD/$dockerfile" --build-arg "GIT_SHA=$sha"
if [ "$args" != "-" ]; then
  old_ifs="$IFS"; IFS=','
  for a in $args; do set -- "$@" --build-arg "$a"; done
  IFS="$old_ifs"
fi
remote="$CI_REGISTRY_IMAGE/$name:$sha"
mkdir -p ci-out/digests
echo "build $name ($dockerfile, $args) -> $remote"
rc=0
[ "$push" = 1 ] || set -- "$@" --no-push
[ -n "$key" ] && set -- "$@" --destination "$CI_REGISTRY_IMAGE/$name:src-$key"
# --push-retry 6: large layers cross Cloudflare to the registry and intermittently hit 524 (origin timeout, pipeline 94)
/kaniko/executor "$@" --destination "$remote" --digest-file "ci-out/digests/$name" --tar-path "$work/image.tar" \
  --snapshot-mode=redo --use-new-run --cache=false --push-retry=6 || rc=$?

# Layer check on the tarball (compressed layers as pushed).
if [ -f "$work/image.tar" ]; then
  over="$(tar -tvf "$work/image.tar" | awk -v l="$limit" '$3 + 0 >= l {print $NF " " int($3 / 1000000) " MB"}')"
  largest="$(tar -tvf "$work/image.tar" | awk '$3 + 0 > m {m = $3 + 0} END {print int(m / 1000000)}')"
  if [ -n "$over" ]; then
    echo "FAIL $name: compressed layer(s) of 95 MB or more (Cloudflare 100 MB request cap, NFR-15):" >&2
    printf '  %s\n' "$over" >&2
    exit 1
  fi
  echo "layers ok: largest compressed blob ${largest} MB (< 95 MB)"
fi
[ "$rc" -eq 0 ] || exit "$rc"
[ "$push" = 1 ] || { echo "BUILD_PUSH=0: not pushed"; exit 0; }
echo "pushed $remote@$(cat "ci-out/digests/$name")"
