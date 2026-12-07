#!/usr/bin/env bash
# kubedock (ADR-0025): the Docker API the integration suites' Testcontainers talk to in CI, where it creates pods in
# namespace aegispulse-ci-it instead of containers. Pinned release, sha256 from the release's checksums file.
#   ci/install-kubedock.sh [dest-dir]      default: .cache/kubedock
# Prints the path of the binary.
set -euo pipefail
version=0.23.0 # 2026-09-14
case "$(uname -m)" in
  x86_64) arch=x86_64; sha256=a58b35b8a8870054a4e4605c4a896e10fdac3e688fcb8b3896e898671ddeaacc ;;
  aarch64 | arm64) arch=arm64; sha256=8d214dd7cc485483bde86193470b436f791e309bb4c4618c142d8fbf7435605d ;;
  *) echo "install-kubedock: unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac
dest="${1:-.cache/kubedock}"
bin="$dest/kubedock-$version"
if [[ ! -x "$bin" ]]; then
  mkdir -p "$dest"
  tgz="$dest/kubedock.tar.gz"
  curl -fsSL --retry 4 --retry-all-errors -A aegispulse-ci/1.0 -o "$tgz" \
    "https://github.com/joyrex2001/kubedock/releases/download/$version/kubedock_linux_$arch.tar.gz"
  echo "$sha256  $tgz" | sha256sum -c - >/dev/null || { echo "install-kubedock: checksum mismatch" >&2; exit 1; }
  tar -xzf "$tgz" -C "$dest" kubedock
  mv "$dest/kubedock" "$bin"
  chmod +x "$bin"
  rm -f "$tgz"
fi
echo "$bin"
