#!/usr/bin/env bash
# MB-09 (PROJECT.md §5.7.3, §9.3 step 5; ADR-0018): AegisPulse vhost, users and grants on the shared cluster RabbitMQ.
# Operator-run, idempotent. Same generated tables as compose's init.sh (packages/contracts/generated/broker), cluster
# naming: vhost aegispulse-{dev|prod}, users suffixed "-dev" in dev, no impersonator tag for anyone.
#
#   kubectl -n rabbitmq port-forward svc/rabbitmq 15672:15672 &          # management API on localhost
#   RABBITMQ_ADMIN_USER=<admin> RABBITMQ_ADMIN_PASSWORD=<from the rabbitmq admin Secret, via env> \
#     infisical run --projectId <dev project, secrets-catalog.yaml> --env=dev --path=/rabbitmq -- \
#       deploy/bootstrap/30-rabbitmq-grants.sh dev users
#   … deploy the topology Job (first deploy), then:
#     infisical run --projectId <dev project> --env=dev --path=/rabbitmq -- deploy/bootstrap/30-rabbitmq-grants.sh dev topic
#
# One Infisical project per environment (ADR-0012 addendum 2026-12-01): pass that environment's --projectId.
# Passwords come only from the environment (infisical run injects RABBITMQ_PASSWORD_* and RABBITMQ_TOPOLOGY_PASSWORD);
# nothing is printed but user names and permission regexes. RABBITMQ_API defaults to http://127.0.0.1:15672/api.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
grants="${GRANTS_DIR:-$here/../../packages/contracts/generated/broker}"
env="${1:-}"; phase="${2:-}"
case "$env" in dev) vhost=aegispulse-dev; sfx=-dev ;; prod) vhost=aegispulse-prod; sfx="" ;; *) env="" ;; esac
[[ -n "$env" && ( "$phase" == users || "$phase" == topic ) ]] || { echo "usage: $0 dev|prod users|topic" >&2; exit 2; }
: "${RABBITMQ_ADMIN_USER:?set RABBITMQ_ADMIN_USER}" "${RABBITMQ_ADMIN_PASSWORD:?set RABBITMQ_ADMIN_PASSWORD}"
api="${RABBITMQ_API:-http://127.0.0.1:15672/api}"
vh="$(printf '%s' "$vhost" | sed 's|/|%2F|g')"

work="$(mktemp -d)"; chmod 700 "$work"; trap 'rm -rf "$work"' EXIT
call() { # METHOD path [json]: credentials via a curl config on stdin and bodies via a 0600 file, never argv
  local method="$1" path="$2" body="${3:-}" data=()
  if [[ -n "$body" ]]; then
    (umask 077 && printf '%s' "$body" > "$work/body")
    data=(--data-binary "@$work/body")
  fi
  local rc=0
  printf 'user = "%s:%s"\n' "$RABBITMQ_ADMIN_USER" "$RABBITMQ_ADMIN_PASSWORD" |
    curl -sf -K - -X "$method" -H 'content-type: application/json' ${data[@]+"${data[@]}"} "$api/$path" || rc=$?
  rm -f "$work/body"
  return "$rc"
}
json_regex() { printf '%s' "$1" | sed 's/\\/\\\\/g'; }
password_for() { # svc_files → RABBITMQ_PASSWORD_FILES
  local var
  var="RABBITMQ_PASSWORD_$(echo "${1#svc_}" | tr '[:lower:]' '[:upper:]')"
  [[ -n "${!var:-}" ]] || { echo "missing $var (run under: infisical run --projectId <$env project> --env=$env --path=/rabbitmq --)" >&2; exit 1; }
  printf '%s' "${!var}"
}
put_user() { # name password: PUT replaces the user; tags stay empty (no administrator, no impersonator)
  [[ -n "$2" ]] || { echo "refusing to set an empty password for $1" >&2; exit 1; }
  call PUT "users/$1" "{\"password\":\"$2\",\"tags\":\"\"}" >/dev/null
}

if [[ "$phase" == users ]]; then
  call PUT "vhosts/$vh" '{}' >/dev/null
  : "${RABBITMQ_TOPOLOGY_PASSWORD:?missing RABBITMQ_TOPOLOGY_PASSWORD (infisical run --path=/rabbitmq)}"
  put_user "aegis_topology$sfx" "$RABBITMQ_TOPOLOGY_PASSWORD"
  call PUT "permissions/$vh/aegis_topology$sfx" '{"configure":".*","write":".*","read":".*"}' >/dev/null
  echo "user aegis_topology$sfx: configure=.* write=.* read=.* (topology Job only)"
  grep -v '^#' "$grants/vhost-permissions.txt" | while read -r user configure write read; do
    [[ -n "$user" ]] || continue
    pw="$(password_for "$user")" || exit 1 # checked before the user is touched: never write an empty password
    put_user "$user$sfx" "$pw"
    call PUT "permissions/$vh/$user$sfx" \
      "{\"configure\":\"$(json_regex "$configure")\",\"write\":\"$(json_regex "$write")\",\"read\":\"$(json_regex "$read")\"}" >/dev/null
    echo "user $user$sfx: configure=$configure write=$write read=$read"
  done
  echo "rabbitmq grants [$env]: users + vhost permissions done; run '$0 $env topic' after the topology Job"
else
  n=0
  while read -r user exchange write read; do
    [[ -n "$user" && "$user" != \#* ]] || continue
    call GET "exchanges/$vh/$exchange" >/dev/null || { echo "exchange $exchange missing in $vhost: run the topology Job first" >&2; exit 1; }
    call PUT "topic-permissions/$vh/$user$sfx" \
      "{\"exchange\":\"$exchange\",\"write\":\"$(json_regex "$write")\",\"read\":\"$(json_regex "$read")\"}" >/dev/null
    n=$((n + 1))
  done < "$grants/topic-permissions.txt"
  echo "rabbitmq grants [$env]: $n topic permissions applied"
fi
