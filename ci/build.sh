#!/usr/bin/env bash
# PROJECT.md §9.2 build:images, ADR-0022: build one application image with buildah (chroot isolation, vfs storage; the
# runner is unprivileged), refuse any compressed layer >= 95 MB before uploading (Cloudflare caps a request at 100 MB,
# NFR-15), push $CI_REGISTRY_IMAGE/<name>:<short sha> and record the pushed digest for the deploy (§9.2 step 3).
#   ci/build.sh <name>            names and build args: ci/images.tsv (same Dockerfiles/args as deploy/compose)
# Env (GitLab predefined): CI_REGISTRY, CI_REGISTRY_USER, CI_REGISTRY_PASSWORD, CI_REGISTRY_IMAGE, CI_COMMIT_SHORT_SHA.
# BUILD_PUSH=0 builds and checks only (no registry needed). Output: ci-out/digests/<name> (sha256:…).
set -euo pipefail
cd "$(dirname "$0")/.."
name="${1:-}"
row="$(awk -F'\t' -v n="$name" '!/^#/ && $1 == n' ci/images.tsv)"
[[ -n "$name" && -n "$row" ]] || { echo "usage: $0 <name from ci/images.tsv>" >&2; exit 2; }
dockerfile="$(cut -f2 <<<"$row")"; args="$(cut -f3 <<<"$row")"
sha="${CI_COMMIT_SHORT_SHA:-$(git rev-parse --short HEAD)}"
push="${BUILD_PUSH:-1}"
limit=$((95 * 1000 * 1000))

export STORAGE_DRIVER=vfs BUILDAH_ISOLATION=chroot BUILDAH_FORMAT=oci
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
# Dockerfiles use Docker Hub short names (node:…, eclipse-temurin:…); without a TTY, buildah's "enforcing" short-name
# mode fails on them, so resolve short names to docker.io only.
printf 'unqualified-search-registries = ["docker.io"]\nshort-name-mode = "permissive"\n' > "$work/registries.conf"
export CONTAINERS_REGISTRIES_CONF="$work/registries.conf"

build_args=(--build-arg "GIT_SHA=$sha")
if [[ "$args" != "-" ]]; then
  IFS=',' read -r -a kv <<<"$args"
  for a in "${kv[@]}"; do build_args+=(--build-arg "$a"); done
fi
local_ref="localhost/aegispulse-$name:$sha"
echo "build $name ($dockerfile, ${args//,/ }) at $sha"
buildah build --layers --pull=missing -f "$dockerfile" "${build_args[@]}" -t "$local_ref" .

# Layer cap (NFR-15): write the image as gzip-compressed OCI blobs (what a registry push uploads) and measure them.
buildah push --quiet "$local_ref" "oci:$work/oci:img" >/dev/null
too_big="$(find "$work/oci/blobs" -type f -size +"$((limit / 1024))"k -print)"
if [[ -n "$too_big" ]]; then
  echo "FAIL $name: compressed layer(s) over 95 MB (Cloudflare 100 MB request cap, NFR-15):" >&2
  for f in $too_big; do echo "  $(basename "$f") $(($(wc -c <"$f") / 1000000)) MB" >&2; done
  exit 1
fi
largest="$(find "$work/oci/blobs" -type f -exec stat -c %s {} + | sort -n | tail -1 | awk '{print int($1/1000000)}')"
echo "layers ok: largest compressed blob ${largest} MB (< 95 MB)"

[[ "$push" == 1 ]] || { echo "BUILD_PUSH=0: not pushed"; exit 0; }
: "${CI_REGISTRY:?}" "${CI_REGISTRY_USER:?}" "${CI_REGISTRY_PASSWORD:?}" "${CI_REGISTRY_IMAGE:?}"
printf '%s' "$CI_REGISTRY_PASSWORD" | buildah login --username "$CI_REGISTRY_USER" --password-stdin "$CI_REGISTRY" >/dev/null
remote="$CI_REGISTRY_IMAGE/$name:$sha"
mkdir -p ci-out/digests
buildah push --retry 3 --digestfile "ci-out/digests/$name" "$local_ref" "docker://$remote"
echo "pushed $remote@$(cat "ci-out/digests/$name")"
