#!/usr/bin/env bash
# PROJECT.md §11 Phase 10: every accepted scanner exception expires and has an owner-visible ticket.
# .trivyignore and .sast-exceptions (ci/check-sast-reports.sh) entries must read:  <ID> exp:YYYY-MM-DD   # ticket: <reference> <why>
# Trivy itself stops ignoring an entry after its exp: date; this check fails the pipeline 0 days after expiry too, so
# a lapsed exception is noticed instead of silently re-blocking builds. ZAP exceptions (ci/zap-rules.tsv) join here
# with the ZAP slice.
set -euo pipefail
cd "$(dirname "$0")/.."
file="${1:-.trivyignore}"
[[ -f "$file" ]] || { echo "check-exceptions: $file absent (no exceptions)"; exit 0; }
today="$(date -u +%F)"; fail=0; n=0
while IFS= read -r line || [[ -n "$line" ]]; do
  [[ -z "${line// }" || "$line" == \#* ]] && continue
  n=$((n + 1))
  if [[ ! "$line" =~ ^([A-Za-z0-9._:/@-]+)[[:space:]]+exp:([0-9]{4}-[0-9]{2}-[0-9]{2})[[:space:]]+#[[:space:]]*ticket:[[:space:]]*[^[:space:]]+ ]]; then
    echo "FAIL $file: '$line' needs '<ID> exp:YYYY-MM-DD # ticket: <ref> <why>'"; fail=1; continue
  fi
  id="${BASH_REMATCH[1]}"; exp="${BASH_REMATCH[2]}"
  if [[ "$exp" < "$today" || "$exp" == "$today" ]]; then echo "FAIL $file: $id expired on $exp"; fail=1; fi
done < "$file"
echo "check-exceptions: $n exception(s) in $file"
exit "$fail"
