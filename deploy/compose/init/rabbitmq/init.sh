#!/bin/sh
# Creates the vhost, the topology user and the per-runtime users via the management API (PROJECT.md §5.7.3).
# Grants come from the contract (ADR-0018): packages/contracts/generated/broker/{vhost,topic}-permissions.txt, generated
# by `make contracts` from topology `principals` — each runtime may write only its own exchanges, only its own routing
# keys on them, and retry/dead-letter only into its own queues. Runtime users cannot declare topology (configure '^$'),
# except the gateway's per-pod SSE queues.
set -eu
API="http://rabbitmq:15672/api"
AUTH="aegis_admin:${RABBITMQ_ADMIN_PASSWORD}"
VHOST="aegispulse-local"
GRANTS="/grants"
put() { curl -sf -u "$AUTH" -H 'content-type: application/json' -X PUT "$API/$1" -d "$2" >/dev/null; }
json_regex() { printf '%s' "$1" | sed 's/\\/\\\\/g'; } # a regex as a JSON string body

put "vhosts/$VHOST" '{}'
put "users/aegis_topology" "{\"password\":\"${RABBITMQ_TOPOLOGY_PASSWORD}\",\"tags\":\"\"}"
put "permissions/$VHOST/aegis_topology" '{"configure":".*","write":".*","read":".*"}'
put "permissions/$VHOST/aegis_admin" '{"configure":".*","write":".*","read":".*"}'

# Local only: the admin may republish captured messages with their original user_id (make demo-mvp replays them as
# broker redelivery would). No runtime or cluster user ever has the impersonator tag (ADR-0018).
# PUT users replaces the whole user, so it re-sends the same password this script authenticates with.
put "users/aegis_admin" "{\"password\":\"${RABBITMQ_ADMIN_PASSWORD}\",\"tags\":\"administrator,impersonator\"}"

grep -v '^#' "$GRANTS/vhost-permissions.txt" | while read -r user configure write read; do
  [ -n "$user" ] || continue
  upper=$(echo "${user#svc_}" | tr '[:lower:]' '[:upper:]')
  pw=$(printenv "RABBITMQ_PASSWORD_${upper}")
  put "users/${user}" "{\"password\":\"${pw}\",\"tags\":\"\"}"
  put "permissions/$VHOST/${user}" "{\"configure\":\"$(json_regex "$configure")\",\"write\":\"$(json_regex "$write")\",\"read\":\"$(json_regex "$read")\"}"
  echo "user ${user}: configure=${configure} write=${write} read=${read}"
done

# Topic permissions name exchanges, which exist only after the topology job. During `make up` on a fresh broker they
# are deferred (exit 0); `make migrate` reruns this after the topology with REQUIRE_TOPIC_PERMISSIONS=1, where a missing
# exchange is an error, so the grants can never silently stay missing.
grep -v '^#' "$GRANTS/topic-permissions.txt" | while read -r user exchange write read; do
  [ -n "$user" ] || continue
  if ! curl -sf -u "$AUTH" "$API/exchanges/$VHOST/$exchange" >/dev/null; then
    [ "${REQUIRE_TOPIC_PERMISSIONS:-0}" = "1" ] && { echo "rabbitmq init: exchange $exchange missing" >&2; exit 1; }
    continue
  fi
  put "topic-permissions/$VHOST/${user}" "{\"exchange\":\"${exchange}\",\"write\":\"$(json_regex "$write")\",\"read\":\"$(json_regex "$read")\"}"
done
# The vhost-scoped listing is not an API route; list all and count this vhost's entries.
applied=$(curl -sf -u "$AUTH" "$API/topic-permissions" | grep -o "\"vhost\":\"$VHOST\"" | wc -l | tr -d ' ')
echo "rabbitmq init: done (${applied} topic permissions applied)"
