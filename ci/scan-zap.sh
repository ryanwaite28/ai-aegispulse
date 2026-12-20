#!/usr/bin/env bash
# PROJECT.md §9.2 verify:dev:zap (slice 10f, ADR-0007): OWASP ZAP against dev through its public hostnames, as an
# attacker sees it (Cloudflare edge included):
#   - baseline (passive) scan of the console;
#   - authenticated API scan (active) driven by /v1/openapi.json, as the TENANT_ADMIN of a throwaway tenant built by
#     ci/lib/dast_world.py from the MB-21 platform-admin login (no standing scanner credential). The active scan is
#     capped below the 15 min access-token TTL.
# Fails on any High-risk alert (rules hidden only by time-boxed IGNORE exceptions in ci/zap-rules.tsv). Reports go to
# ci-out/zap/ (JSON + XML) and, when configured, to DefectDojo (non-blocking).
# prod (verify:prod:zap, after a promotion): the passive baseline of the console only. No active scan, no tenant, no
# credential and no request to the API beyond what the console page loads (ADR-0014): the active branch below is
# reachable for dev only.
#   ci/scan-zap.sh dev|prod     (runs inside the pinned ZAP image)
# Exit: 0 no High · 1 High alert or scan error · 2 not configured (MB-21 variables missing; allowed failure).
set -euo pipefail
cd "$(dirname "$0")/.."
env="${1:-}"
case "$env" in
  dev) api="https://aegispulse-api.rmwhs-dev.space"; console="https://aegispulse.rmwhs-dev.space" ;;
  prod) api=""; console="https://aegispulse.rmwhs.com" ;;
  *) echo "usage: $0 dev|prod" >&2; exit 2 ;;
esac
[[ -x /zap/zap-baseline.py ]] || { echo "zap: this script runs inside the ZAP image" >&2; exit 1; }
max_min="${ZAP_MAX_SCAN_MIN:-12}"
# The API ingress allows 20 requests/s per client IP (burst x3) and answers 503 above that (PROJECT.md §5.9). An
# unthrottled active scan had ~40% of its requests refused; ZAP's boolean SQL-injection test then compared real
# responses with 503 pages and reported injection on whatever it was testing (pipelines 155-159). The scan now stays
# under the limit (ZAP network add-on rate-limit rule; option names verified against the pinned image).
max_rps="${ZAP_MAX_RPS:-16}"
# JVM heap, fixed below the job's memory limit (aegis-build runner: 4 GiB). zap.sh sizes the heap at 1/4 of memory but
# reads only the cgroup v1 limit; on the cgroup v2 nodes (Ubuntu 26.04) it took the host's ~31 GiB and set -Xmx ~7.8 GiB,
# so the heap could outgrow the pod and the active scan was OOM-killed (pipeline 243, exit 137). zap.sh takes an
# -Xmx argument as an override; the packaged scans pass -z tokens through to it.
heap="-Xmx${ZAP_HEAP_MB:-2560}m"
wrk=/zap/wrk # the packaged scans read the rules file from, and write reports to, this directory
mkdir -p "$wrk" ci-out/zap
cp ci/zap-rules.tsv "$wrk/rules.tsv"
token_file="$(mktemp)"; trap 'rm -f "$token_file"' EXIT

if [[ "$env" == dev ]]; then
  rc=0; python3 ci/lib/dast_world.py "$token_file" || rc=$?
  if [[ $rc -eq 2 ]]; then exit 2; elif [[ $rc -ne 0 ]]; then echo "zap: could not build the DAST tenant" >&2; exit 1; fi
fi

scan() { # scan <label> <script> <args...>: ZAP exits 0 clean, 1 FAIL rule, 2 WARN, 3+ error
  local label="$1" code=0; shift
  (cd "$wrk" && "$@") || code=$?
  if [[ $code -gt 2 ]]; then echo "zap: $label scan error (exit $code)" >&2; exit 1; fi
}
echo "zap [$env]: passive baseline of $console"
scan baseline /zap/zap-baseline.py -t "$console" -c rules.tsv -J baseline.json -x baseline.xml -I -m 3 -z "$heap"
reports=(baseline)
if [[ "$env" == dev ]]; then
  reports+=(api)
  rule="network.ratelimit.rules.rule(0)"
  rate_limit="-config $rule.description=ingress-limit -config $rule.enabled=true -config $rule.regex=false"
  rate_limit+=" -config $rule.matchStr=${api#https://} -config $rule.reqsPerSec=$max_rps -config $rule.groupBy=RULE"
  # ADR-0014: ZAP itself never requests any other host (redirects, links found while attacking, a server entry that
  # escaped the pin). Global exclusion of every URL off the API host; option names from the pinned image's jar
  # (GlobalExcludeURLParam). The report check after the scan stays as the last line.
  # "[.]", not "\.": ZAP splits -z with shlex, which drops unquoted backslashes.
  host_re="${api#https://}"; host_re="${host_re//./[.]}"
  excl="globalexcludeurl.url_list.url(0)"
  rate_limit+=" -config $excl.regex=^https?://(?!${host_re}(?::443)?/).* -config $excl.enabled=true"
  rate_limit+=" -config $excl.description=only-the-dev-api"
  # The published document lists every server, prod included, and ZAP queues each operation against each one
  # (pipeline 223 sent 80 requests to the prod hostname). Scan a copy whose only server is $api.
  python3 ci/lib/zap_openapi.py pin "$api" "$wrk/openapi.json" || exit 1
  echo "zap [$env]: authenticated API scan of $api (OpenAPI, active, max ${max_min} min, max ${max_rps} requests/s)"
  ZAP_AUTH_HEADER=Authorization ZAP_AUTH_HEADER_VALUE="Bearer $(cat "$token_file")" ZAP_AUTH_HEADER_SITE="${api#https://}" \
    scan api /zap/zap-api-scan.py -t openapi.json -f openapi -c rules.tsv -J api.json -x api.xml -I \
    -z "$heap -config scanner.maxScanDurationInMins=$max_min $rate_limit"
fi
json=()
for r in "${reports[@]}"; do cp "$wrk/$r.json" "$wrk/$r.xml" ci-out/zap/; json+=("ci-out/zap/$r.json"); done
allowed="${console#https://}"; [[ -n "$api" ]] && allowed+=",${api#https://}"
python3 ci/lib/zap_openapi.py check "$allowed" "${json[@]}" || { echo "zap: the scan left its target hosts" >&2; exit 1; }

if [[ "$env" == dev ]]; then # DefectDojo holds dev findings; the prod baseline stays a pipeline artifact
  python3 ci/lib/report_upload.py defectdojo || echo "zap: DefectDojo upload unavailable (reporting only, not a gate)"
fi

status=0
python3 - "${json[@]}" <<'PY' || status=$?
import json, sys
risk = {"0": "Info", "1": "Low", "2": "Medium", "3": "High"}
high, counts = [], {}
for path in sys.argv[1:]:
    for site in json.load(open(path)).get("site") or []:
        for a in site.get("alerts") or []:
            r = risk.get(str(a.get("riskcode")), "?")
            counts[r] = counts.get(r, 0) + 1
            if r == "High":
                high.append(f"  HIGH {a.get('pluginid')} {a.get('alert')} ({a.get('count', '?')} instance(s)) on {site.get('@name')}")
refused = sum(
    1
    for path in sys.argv[1:]
    for site in json.load(open(path)).get("site") or []
    for a in site.get("alerts") or []
    for i in a.get("instances") or []
    if str(a.get("pluginid")) == "100000" and i.get("evidence") == "503"
)
if refused:
    print(f"zap: WARNING: {refused} request(s) were answered 503 (rate limit or outage); comparison-based alerts are unreliable")
print("zap: alerts by risk: " + ", ".join(f"{k} {v}" for k, v in sorted(counts.items())) if counts else "zap: no alerts")
for h in high:
    print(h)
sys.exit(1 if high else 0)
PY
[[ $status -eq 0 ]] || exit 1
mkdir -p "ci-out/verified/$env" && echo "${CI_COMMIT_SHA:-local} ${CI_JOB_ID:-0}" > "ci-out/verified/$env/zap" # ADR-0026
