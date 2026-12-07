#!/usr/bin/env bash
# Sourced by ci/sign.sh and ci/deploy.sh (MB-13). Keyed cosign v3 without a transparency log: the trust anchor is the
# key pair (private key + password and public key in Infisical AegisPulse Dev `/ci`, read through
# ci/lib/infisical_secrets.py into the environment, never argv or disk).
# cosign v3 rejects --tlog-upload=false unless signing-config mode is off (verified 2026-12-06 against a local
# registry: sign + verify OK, a foreign key rejected).
# shellcheck disable=SC2034 # used by the scripts that source this file
COSIGN_SIGN_FLAGS=(--yes --use-signing-config=false --tlog-upload=false)
# shellcheck disable=SC2034
COSIGN_VERIFY_FLAGS=(--insecure-ignore-tlog=true)

cosign_login() { # registry auth for cosign in a private DOCKER_CONFIG (job token; the password goes via stdin)
  : "${work:?cosign_login needs \$work}" "${CI_REGISTRY:?}" "${CI_REGISTRY_USER:?}" "${CI_REGISTRY_PASSWORD:?}"
  export DOCKER_CONFIG="$work/docker"
  mkdir -p "$DOCKER_CONFIG" && chmod 700 "$DOCKER_CONFIG"
  printf '%s' "$CI_REGISTRY_PASSWORD" | cosign login "$CI_REGISTRY" -u "$CI_REGISTRY_USER" --password-stdin >/dev/null
}
