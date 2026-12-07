#!/usr/bin/env bash
# SonarScanner CLI + the Node.js runtime SonarJS needs for JS/TS (ADR-0024), pinned and sha256-verified. The scanner
# zip (Maven Central; sha256 cross-checked against the published .sha1) runs on the job's JRE (Temurin 25). Node is the
# official linux tarball of the version our images use (sha256 from nodejs.org SHASUMS256.txt).
#   ci/install-sonar-scanner.sh [dest-dir]      default: .cache/sonar-scanner (kept in the job cache)
# Prints: <scanner bin/sonar-scanner> <node bin/node>
set -euo pipefail
version=8.4.0.16527 # 2026-11-09
sha256=0bc442965fe778693e714234b75ad9ee8667d6fe53e90556f86eb215fa4073a5
node_version=24.22.3 # 2026-11-11
case "$(uname -m)" in
  x86_64) node_arch=x64; node_sha256=4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb ;;
  aarch64 | arm64) node_arch=arm64; node_sha256=6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c ;;
  *) echo "install-sonar-scanner: unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac
dest="${1:-.cache/sonar-scanner}"
mkdir -p "$dest"
fetch() { # fetch <url> <file> <sha256>
  curl -fsSL --retry 4 --retry-all-errors -A aegispulse-ci/1.0 -o "$2" "$1"
  echo "$3  $2" | sha256sum -c - >/dev/null || { echo "install-sonar-scanner: checksum mismatch for $1" >&2; exit 1; }
}
dir="$dest/sonar-scanner-$version"
if [[ ! -x "$dir/bin/sonar-scanner" ]]; then
  zip="$dest/sonar-scanner-cli-$version.zip"
  fetch "https://repo1.maven.org/maven2/org/sonarsource/scanner/cli/sonar-scanner-cli/$version/sonar-scanner-cli-$version.zip" \
    "$zip" "$sha256"
  python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$zip" "$dest"
  chmod +x "$dir/bin/sonar-scanner"
  unlink "$zip"
fi
node_dir="$dest/node-v$node_version-linux-$node_arch"
if [[ ! -x "$node_dir/bin/node" ]]; then
  tarball="$dest/node-v$node_version-linux-$node_arch.tar.xz"
  fetch "https://nodejs.org/dist/v$node_version/node-v$node_version-linux-$node_arch.tar.xz" "$tarball" "$node_sha256"
  python3 -c 'import sys, tarfile; tarfile.open(sys.argv[1]).extractall(sys.argv[2], filter="data")' "$tarball" "$dest"
  unlink "$tarball"
fi
echo "$dir/bin/sonar-scanner $node_dir/bin/node"
