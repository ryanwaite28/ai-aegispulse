#!/bin/sh
# PROJECT.md §9.6 release (Phase 10): on a vMAJOR.MINOR.PATCH tag, write the release notes for that version from
# CHANGELOG.md into ci-out/release-notes.md; the job's `release:` keyword then creates the GitLab Release.
# Moving [Unreleased] into "## [X.Y.Z] - date" is part of the owner's release commit on main (§9.6, ADR-0020): this
# script only reads. It fails if the section is missing or empty, so a tag never ships without notes.
#   ci/release.sh            (CI_COMMIT_TAG=v1.2.3)      CHANGELOG=<path> to test with another file
set -eu
tag="${CI_COMMIT_TAG:-}"
case "$tag" in
  v[0-9]*.[0-9]*.[0-9]*) ;;
  *) echo "release: CI_COMMIT_TAG '$tag' is not vMAJOR.MINOR.PATCH" >&2; exit 2 ;;
esac
version="${tag#v}"
changelog="${CHANGELOG:-CHANGELOG.md}"
mkdir -p ci-out
awk -v v="$version" '
  index($0, "## [" v "]") == 1 { on = 1; next }
  on && /^## \[/ { exit }
  on { print }
' "$changelog" > ci-out/release-notes.md
if ! grep -q '[^[:space:]]' ci-out/release-notes.md; then
  echo "release: CHANGELOG.md has no non-empty '## [$version]' section; move [Unreleased] into it on main first (§9.6)" >&2
  exit 1
fi
{ printf '\n---\nImages: the digests verified on dev (deploy/releases, ci-out/releases/dev). Commit %s.\n' "${CI_COMMIT_SHORT_SHA:-$(git rev-parse --short HEAD 2>/dev/null || echo unknown)}"; } >> ci-out/release-notes.md
echo "release: notes for $tag ($(wc -l < ci-out/release-notes.md | tr -d ' ') lines) -> ci-out/release-notes.md"
