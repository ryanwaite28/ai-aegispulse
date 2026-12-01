#!/usr/bin/env bash
# PROJECT.md §9.2 env:sleep:dev (nightly schedule) and make env-sleep: scale a non-prod namespace to zero.
exec "$(dirname "$0")/lib/env-power.sh" sleep "${1:-}"
