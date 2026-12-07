#!/usr/bin/env bash
# PROJECT.md §9.2 / ADR-0026: the promotion record. Prod receives only the digest set dev verified for the same commit.
#   ci/release-record.sh publish dev   after dev verification: build the record from deploy:dev's release file and the
#                                      markers of verify:dev:{smoke,netpol,zap} (ci-out/verified/dev/), sign it with the
#                                      project key, store record + signature per commit, read both back and verify.
#   ci/release-record.sh fetch dev     before a prod deploy: download the record of $CI_COMMIT_SHA, verify its signature
#                                      and its claims, and write its digests to ci-out/digests/ (replacing what is there).
# Store: the project's generic package registry, package aegispulse-release, version = the full commit id (job token).
# Anyone with a job token can upload there, so the signature is the control: only pipelines of protected refs can read
# the signing key (Infisical /ci, MB-13).
# Env: CI_API_V4_URL, CI_PROJECT_ID, CI_JOB_TOKEN, CI_COMMIT_SHA; COSIGN_PUBLIC_KEY; publish also COSIGN_PRIVATE_KEY and
# COSIGN_PASSWORD (all three through ci/lib/infisical_secrets.py; never argv or disk).
# Exit: 0 ok · 1 failed (fetch: no record, bad signature or bad record: nothing may be deployed) · 2 publish: dev
# verification incomplete, nothing recorded (allowed failure, shown as a warning).
set -euo pipefail
cd "$(dirname "$0")/.."
cmd="${1:-}"; env="${2:-}"
[[ ( "$cmd" == publish || "$cmd" == fetch ) && "$env" == dev ]] || { echo "usage: $0 publish|fetch dev" >&2; exit 1; }
: "${CI_API_V4_URL:?}" "${CI_PROJECT_ID:?}" "${CI_JOB_TOKEN:?}" "${CI_COMMIT_SHA:?}"
[[ "$CI_COMMIT_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "release-record: CI_COMMIT_SHA is not a full commit id" >&2; exit 1; }
[[ -n "${COSIGN_PUBLIC_KEY:-}" ]] || { echo "release-record: COSIGN_PUBLIC_KEY unavailable (Infisical /ci, MB-13)" >&2; exit 1; }
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT; chmod 700 "$work"
# shellcheck source=ci/lib/cosign.sh
. ci/lib/cosign.sh
base="$CI_API_V4_URL/projects/$CI_PROJECT_ID/packages/generic/aegispulse-release/$CI_COMMIT_SHA"
# the job token goes to curl through a private config file (bash builtin: never argv)
(umask 077; printf 'header = "JOB-TOKEN: %s"\nuser-agent = "aegispulse-ci/1.0"\n' "$CI_JOB_TOKEN" > "$work/curl.conf")
api() { curl -fsS --retry 3 --retry-delay 5 --connect-timeout 20 -m 120 -K "$work/curl.conf" "$@"; }

get() { # get <file> <out>: 0 only for a direct answer with the file. A redirect is not followed: the job token is a
  # custom header, and curl would send it on to the redirect target.
  local code
  code="$(api -o "$2" -w '%{http_code}' "$base/$1" 2>/dev/null)" || return 1
  [[ "$code" == 200 || ( "$base" == file://* && "$code" == 000 ) ]] \
    || { echo "release-record: the package registry answered $code for $1 (a direct 200 is required)" >&2; return 1; }
}
download() { # download <dir>: record + signature of this commit, signature verified
  mkdir -p "$1"
  get "$env.json" "$1/$env.json" \
    || { echo "release-record: no $env record for ${CI_COMMIT_SHA:0:8}: this commit has not passed $env verification" >&2; return 1; }
  get "$env.bundle" "$1/$env.bundle" \
    || { echo "release-record: the record of ${CI_COMMIT_SHA:0:8} has no signature" >&2; return 1; }
  cosign verify-blob "${COSIGN_VERIFY_FLAGS[@]}" --key env://COSIGN_PUBLIC_KEY --bundle "$1/$env.bundle" "$1/$env.json" \
    >/dev/null 2>&1 || { echo "release-record: signature check failed (not signed with the project key)" >&2; return 1; }
}

if [[ "$cmd" == fetch ]]; then
  download "$work/got"
  python3 ci/lib/release_record.py digests "$work/got/$env.json" "$work/digests"
  rm -rf ci-out/digests && mkdir -p ci-out && cp -R "$work/digests" ci-out/digests
  exit 0
fi

[[ -n "${COSIGN_PRIVATE_KEY:-}" && -n "${COSIGN_PASSWORD:-}" ]] \
  || { echo "release-record: COSIGN_PRIVATE_KEY / COSIGN_PASSWORD unavailable (Infisical /ci, MB-13)" >&2; exit 1; }
release="ci-out/releases/$env/latest.json"
[[ -s "$release" ]] || { echo "release-record: $release missing (needs this pipeline's deploy:$env artifacts)" >&2; exit 1; }
python3 ci/lib/release_record.py build "$release" "ci-out/verified/$env" "$work/$env.json"
cosign sign-blob "${COSIGN_SIGN_FLAGS[@]}" --key env://COSIGN_PRIVATE_KEY --bundle "$work/$env.bundle" "$work/$env.json" \
  >/dev/null 2>&1 || { echo "release-record: signing failed" >&2; exit 1; }
for f in "$env.json" "$env.bundle"; do
  api -o /dev/null --upload-file "$work/$f" "$base/$f" || { echo "release-record: upload of $f failed" >&2; exit 1; }
done
# read back what a prod deploy will read, and check it the same way
download "$work/back"
cmp -s "$work/$env.json" "$work/back/$env.json" || { echo "release-record: the stored record differs from the signed one" >&2; exit 1; }
python3 ci/lib/release_record.py digests "$work/back/$env.json" "$work/digests" >/dev/null
cp "$work/$env.json" "ci-out/releases/$env/verified.json"
echo "release-record [$env]: ${CI_COMMIT_SHA:0:8} recorded and signed; read back and verified"
