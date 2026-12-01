#!/usr/bin/env bash
# make env-wake: bring a slept non-prod namespace back (stores first).
exec "$(dirname "$0")/lib/env-power.sh" wake "${1:-}"
