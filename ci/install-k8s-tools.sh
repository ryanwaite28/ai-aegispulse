#!/usr/bin/env bash
# Interim CI installer for the pinned Phase 9 manifest tools (docs/steering/tech.md), linux/amd64 only.
# Every archive is verified against the sha256 published with its release and committed here; a mismatch aborts.
# To be replaced by a pinned CI tools image once Phase 10 settles the image build path (kaniko vs. buildah).
# Usage: ci/install-k8s-tools.sh [bin-dir]   (default /usr/local/bin)
set -euo pipefail
bin="${1:-/usr/local/bin}"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
fetch() { # name url sha256 member
  # GitHub release downloads intermittently fail with non-standard codes (618, pipelines 62 and 78), which plain
  # --retry does not retry; the sha256 check below still guards every byte.
  curl -fsSL --retry 5 --retry-all-errors --retry-delay 5 --connect-timeout 20 -o "$work/$1.tgz" "$2"
  echo "$3  $work/$1.tgz" | sha256sum -c --quiet -
  tar -xzf "$work/$1.tgz" -C "$work" "$4"
  install -m 0755 "$work/$4" "$bin/$4"
}
fetch kustomize "https://github.com/kubernetes-sigs/kustomize/releases/download/kustomize%2Fv5.8.3/kustomize_v5.8.3_linux_amd64.tar.gz" \
  cb9e31198d3f63b44848bd0afc4c8efc56e6cfef9c93a4a39a211940e6decd61 kustomize
fetch kubeconform "https://github.com/yannh/kubeconform/releases/download/v0.8.0/kubeconform-linux-amd64.tar.gz" \
  9bc2bffbf71f261128533edaf912153948b7ff238f9a531ae6d34466ec287883 kubeconform
fetch trivy "https://github.com/aquasecurity/trivy/releases/download/v0.76.2/trivy_0.76.2_Linux-64bit.tar.gz" \
  bc0fc726e017b8927a62b2d3531d7a84ee01769daf5c99ed866dced54089fdbf trivy
kustomize version; kubeconform -v; trivy --version | head -1
