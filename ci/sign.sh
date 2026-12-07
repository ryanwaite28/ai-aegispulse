#!/usr/bin/env bash
# PROJECT.md §9.2 sign:images (MB-13): signs every image digest this pipeline deploys (ci-out/digests, built or reused),
# so ci/deploy.sh can verify each one against the public key before applying, and attaches each scanned image's SBOM as
# a signed attestation. A digest that already carries a valid signature (a reused image) is not signed again: cosign v3
# adds a signature on every call, and they would pile up by one per pipeline.
# Run as: python3 ci/lib/infisical_secrets.py run COSIGN_PRIVATE_KEY COSIGN_PASSWORD COSIGN_PUBLIC_KEY -- ./ci/sign.sh
# Exit: 0 every digest carries a signature · 1 a signature or attestation failed, or a key is missing.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${CI_REGISTRY_IMAGE:?}"
[[ -n "${COSIGN_PRIVATE_KEY:-}" && -n "${COSIGN_PASSWORD:-}" && -n "${COSIGN_PUBLIC_KEY:-}" ]] \
  || { echo "sign: COSIGN_PRIVATE_KEY / COSIGN_PASSWORD / COSIGN_PUBLIC_KEY unavailable (Infisical /ci, MB-13)" >&2; exit 1; }
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT; chmod 700 "$work"
# shellcheck source=ci/lib/cosign.sh
. ci/lib/cosign.sh
cosign_login
n=0; signed=0; attested=0; kept=0
while IFS=$'\t' read -r name _; do
  [[ -z "$name" || "$name" == \#* ]] && continue
  digest="$(tr -d '[:space:]' < "ci-out/digests/$name")"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "sign: malformed digest for $name" >&2; exit 1; }
  if cosign verify "${COSIGN_VERIFY_FLAGS[@]}" --key env://COSIGN_PUBLIC_KEY "$CI_REGISTRY_IMAGE/$name@$digest" >/dev/null 2>&1; then
    echo "sign $name: $digest already signed"
  else
    cosign sign "${COSIGN_SIGN_FLAGS[@]}" --key env://COSIGN_PRIVATE_KEY "$CI_REGISTRY_IMAGE/$name@$digest" >/dev/null 2>&1 \
      || { echo "sign: $name failed" >&2; exit 1; }
    echo "sign $name: $digest signed"
    signed=$((signed + 1))
  fi
  n=$((n + 1))
  # SBOM attestation (§9.2, Phase 10): the Syft CycloneDX SBOM that scan:images produced for this digest, signed with
  # the same key and attached to the image. Once per digest: cosign v3 adds a new attestation on every call (--replace
  # did not replace in a test against a registry, 2026-12-07), so a digest that already carries a valid one is skipped.
  # An image that was not scanned in this pipeline has no SBOM here and keeps whatever attestation it has.
  sbom="ci-out/sbom/$name.cdx.json"
  if [[ ! -s "$sbom" ]]; then
    echo "sign $name: no SBOM in this pipeline (image not scanned here); attestation unchanged"
  elif cosign verify-attestation "${COSIGN_VERIFY_FLAGS[@]}" --key env://COSIGN_PUBLIC_KEY --type cyclonedx \
    "$CI_REGISTRY_IMAGE/$name@$digest" >/dev/null 2>&1; then
    echo "sign $name: SBOM attestation already present"
    kept=$((kept + 1))
  else
    cosign attest "${COSIGN_SIGN_FLAGS[@]}" --key env://COSIGN_PRIVATE_KEY --type cyclonedx --predicate "$sbom" \
      "$CI_REGISTRY_IMAGE/$name@$digest" >/dev/null 2>&1 || { echo "sign: SBOM attestation of $name failed" >&2; exit 1; }
    echo "sign $name: SBOM attested"
    attested=$((attested + 1))
  fi
done < ci/images.tsv
echo "sign: $n image digest(s) carry a signature ($signed new); SBOM attestations: $attested new, $kept already present"
