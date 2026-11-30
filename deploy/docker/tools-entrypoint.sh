#!/bin/sh
# aegispulse-tools dispatcher: one named job per run, nothing else (no shell passthrough).
set -eu
cd /app
job="${1:-}"
[ $# -gt 0 ] && shift
case "$job" in
  topology) exec node --import tsx node_modules/@aegispulse/contracts/scripts/topology-assert.ts "$@" ;;
  buckets) exec node --import tsx src/buckets.ts ;;
  *) echo "usage: aegispulse-tools topology [--check] | buckets" >&2; exit 2 ;;
esac
