#!/usr/bin/env bash
# Sourced by the Java CI scripts. gradle_warmup: fetch the wrapper's Gradle distribution with retries. The wrapper
# tries once; a dropped download (pipeline 153: "Attempt 1/1 failed. Reason: Broken pipe") then failed the whole job
# before any test ran. The distribution's checksum is still verified by the wrapper on every attempt.
gradle_warmup() {
  local attempt
  for attempt in 1 2 3; do
    ./gradlew --no-daemon -q --version >/dev/null && return 0
    echo "gradle: distribution download failed (attempt $attempt/3)" >&2
    [[ $attempt -lt 3 ]] && sleep $((attempt * 15))
  done
  return 1
}
