#!/usr/bin/env bash
# PROJECT.md §9.2 sign:images (MB-13): signs every image digest this pipeline deploys (ci-out/digests, built or reused),
# so ci/deploy.sh can verify each one against the public key before applying. Re-signing a digest signed in an earlier
# pipeline is harmless and covers reused images that were built before signing existed.
# Run as: python3 ci/lib/infisical_secrets.py run COSIGN_PRIVATE_KEY COSIGN_PASSWORD -- ./ci/sign.sh
# Exit: 0 all signed · 1 a signature failed or the key is missing.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${CI_REGISTRY_IMAGE:?}"
[[ -n "${COSIGN_PRIVATE_KEY:-}" && -n "${COSIGN_PASSWORD:-}" ]] \
  || { echo "sign: COSIGN_PRIVATE_KEY / COSIGN_PASSWORD unavailable (Infisical /ci, MB-13)" >&2; exit 1; }
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT; chmod 700 "$work"
# shellcheck source=ci/lib/cosign.sh
. ci/lib/cosign.sh
cosign_login
n=0
while IFS=$'\t' read -r name _; do
  [[ -z "$name" || "$name" == \#* ]] && continue
  digest="$(tr -d '[:space:]' < "ci-out/digests/$name")"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "sign: malformed digest for $name" >&2; exit 1; }
  cosign sign "${COSIGN_SIGN_FLAGS[@]}" --key env://COSIGN_PRIVATE_KEY "$CI_REGISTRY_IMAGE/$name@$digest" >/dev/null 2>&1 \
    || { echo "sign: $name failed" >&2; exit 1; }
  echo "sign $name: $digest signed"
  n=$((n + 1))
done < ci/images.tsv
echo "sign: $n image digest(s) signed"
