#!/usr/bin/env bash
# Interim CI installer for the pinned Phase 9 manifest tools (docs/steering/tech.md), linux/amd64 only.
# Every archive is verified against the sha256 published with its release and committed here; a mismatch aborts.
# To be replaced by a pinned CI tools image built the same way as the app images (kaniko, ADR-0022).
# Usage: ci/install-k8s-tools.sh [bin-dir]   (default /usr/local/bin); INSTALL_ONLY="trivy syft" limits the set
# (the per-image scan jobs need only those two, slice 10e).
set -euo pipefail
bin="${1:-/usr/local/bin}"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
want() { [[ -z "${INSTALL_ONLY:-}" || " ${INSTALL_ONLY} " == *" $1 "* ]]; }
fetch() { # name url sha256 member
  # GitHub release downloads intermittently fail with non-standard codes (618, pipelines 62 and 78), which plain
  # --retry does not retry; the sha256 check below still guards every byte.
  curl -fsSL --retry 5 --retry-all-errors --retry-delay 5 --connect-timeout 20 -o "$work/$1.tgz" "$2"
  echo "$3  $work/$1.tgz" | sha256sum -c --quiet -
  tar -xzf "$work/$1.tgz" -C "$work" "$4"
  install -m 0755 "$work/$4" "$bin/$4"
}
want kustomize && fetch kustomize "https://github.com/kubernetes-sigs/kustomize/releases/download/kustomize%2Fv5.8.3/kustomize_v5.8.3_linux_amd64.tar.gz" \
  cb9e31198d3f63b44848bd0afc4c8efc56e6cfef9c93a4a39a211940e6decd61 kustomize
want kubeconform && fetch kubeconform "https://github.com/yannh/kubeconform/releases/download/v0.8.0/kubeconform-linux-amd64.tar.gz" \
  9bc2bffbf71f261128533edaf912153948b7ff238f9a531ae6d34466ec287883 kubeconform
want trivy && fetch trivy "https://github.com/aquasecurity/trivy/releases/download/v0.76.2/trivy_0.76.2_Linux-64bit.tar.gz" \
  bc0fc726e017b8927a62b2d3531d7a84ee01769daf5c99ed866dced54089fdbf trivy
want syft && fetch syft "https://github.com/anchore/syft/releases/download/v1.57.2/syft_1.57.2_linux_amd64.tar.gz" \
  ad92bd3ec1b94a3df01d4d0aec199afa9c42b72e86da436ff5f837914d32706b syft # CycloneDX SBOMs (ci/scan-trivy.sh)
# kubectl (ci/deploy.sh, Phase 10b) ships as a bare binary, matching the cluster's v1.36.3; same sha256 pinning.
if want kubectl; then
  curl -fsSL --retry 5 --retry-all-errors --retry-delay 5 --connect-timeout 20 -o "$work/kubectl" \
    "https://dl.k8s.io/release/v1.36.3/bin/linux/amd64/kubectl"
  echo "ebbd080e7c2e275093b55915722043257eb24004363e20acb3c4d71919f88336  $work/kubectl" | sha256sum -c --quiet -
  install -m 0755 "$work/kubectl" "$bin/kubectl"
fi
# cosign (sign:images, ci/deploy.sh verify; MB-13), bare binary v3.1.4 (2026-10-20), sha256 from cosign_checksums.txt.
if want cosign; then
  curl -fsSL --retry 5 --retry-all-errors --retry-delay 5 --connect-timeout 20 -o "$work/cosign" \
    "https://github.com/sigstore/cosign/releases/download/v3.1.4/cosign-linux-amd64"
  echo "424e2c97d0b45fd7a6b608a87f090f35633f4c23ece5f092d48bba11aaf4bbfa  $work/cosign" | sha256sum -c --quiet -
  install -m 0755 "$work/cosign" "$bin/cosign"
fi
# sed -n 1p reads all input (head -1 closes the pipe early: SIGPIPE, exit 141 under pipefail, deploy:dev pipeline 93)
if want kustomize; then kustomize version; fi
if want kubeconform; then kubeconform -v; fi
if want trivy; then trivy --version | sed -n 1p; fi
if want kubectl; then kubectl version --client | sed -n 1p; fi
if want syft; then syft version | sed -n 2p; fi
if want cosign; then cosign version 2>&1 | sed -n "/GitVersion/p"; fi
