#!/usr/bin/env bash
# Self-tests for the CI guardrail scripts. Each case asserts an exit code against a fixture.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; ci="$(cd "$here/.." && pwd)"
pass=0; fail=0
expect() { # expect <name> <expected-exit> <cmd...>
  local name="$1" want="$2"; shift 2
  local out; out="$("$@" 2>&1)"; local rc=$?
  if [[ "$rc" == "$want" ]]; then pass=$((pass+1)); echo "ok   - $name"; else fail=$((fail+1)); echo "FAIL - $name (exit $rc, want $want)"; printf '       %s\n' "${out//$'\n'/$'\n'       }"; fi
}
expect_says() { # expect_says <name> <expected-exit> <text the output must contain> <cmd...>: the exit code and the reason
  local name="$1" want="$2" text="$3"; shift 3
  local out; out="$("$@" 2>&1)"; local rc=$?
  if [[ "$rc" == "$want" && "$out" == *"$text"* ]]; then pass=$((pass+1)); echo "ok   - $name"; else fail=$((fail+1)); echo "FAIL - $name (exit $rc, want $want saying '$text')"; printf '       %s\n' "${out//$'\n'/$'\n'       }"; fi
}
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT

# --- check-boundaries ---
mkdir -p "$tmp/clean/gateway/nest-http/src/clients" "$tmp/clean/services/files/src/service"
echo "import { request } from 'undici';" > "$tmp/clean/gateway/nest-http/src/clients/files.client.ts"
echo "import type { FileRow } from '../db/files.repository.js';" > "$tmp/clean/services/files/src/service/files.service.ts"
expect "boundaries: clean tree passes" 0 "$ci/check-boundaries.sh" "$tmp/clean"

mkdir -p "$tmp/bad1/gateway/nest-http/src"; echo "import { Pool } from 'pg';" > "$tmp/bad1/gateway/nest-http/src/x.ts"
expect "boundaries: gateway importing pg fails" 1 "$ci/check-boundaries.sh" "$tmp/bad1"
mkdir -p "$tmp/bad2/workers/scheduler-trigger/src"; echo "import Redis from 'ioredis';" > "$tmp/bad2/workers/scheduler-trigger/src/y.ts"
expect "boundaries: worker importing ioredis fails" 1 "$ci/check-boundaries.sh" "$tmp/bad2"
mkdir -p "$tmp/bad3/gateway/nest-http/src/modules/cases"; touch "$tmp/bad3/gateway/nest-http/src/modules/cases/cases.service.ts"
expect "boundaries: *.service.ts in gateway fails" 1 "$ci/check-boundaries.sh" "$tmp/bad3"
mkdir -p "$tmp/bad4/services/cases-ts/src/domain"; echo "import Fastify from 'fastify';" > "$tmp/bad4/services/cases-ts/src/domain/policy.ts"
expect "boundaries: fastify import in domain fails" 1 "$ci/check-boundaries.sh" "$tmp/bad4"
mkdir -p "$tmp/bad5/services/risk-scoring/src/aegis_risk/service"; echo "from fastapi import APIRouter" > "$tmp/bad5/services/risk-scoring/src/aegis_risk/service/score.py"
expect "boundaries: fastapi import in python service layer fails" 1 "$ci/check-boundaries.sh" "$tmp/bad5"

if command -v node >/dev/null && (cd "$ci/.." && node -e "require.resolve('typescript')") 2>/dev/null; then
ctl="gateway/nest-http/src/modules/x"
mkdir -p "$tmp/bad6/$ctl" "$tmp/ok6/$ctl"
cat > "$tmp/bad6/$ctl/x.controller.ts" <<'TS'
@Controller("v1/x")
export class XController {
  constructor(private readonly a: ACasesClient, private readonly b: BFilesClient) {}
  async get(): Promise<unknown> { const one = await this.a.call("x", {}); return this.b.call("y", one); }
}
TS
expect_says "boundaries: two service-client calls in one controller method fail" 1 "XController.get makes 2" "$ci/check-boundaries.sh" "$tmp/bad6"
cat > "$tmp/ok6/$ctl/x.controller.ts" <<'TS'
@Controller("v1/x")
export class XController {
  constructor(private readonly a: ACasesClient) {}
  async update(input: { s?: string }): Promise<unknown> {
    if ("s" in input) { return this.a.call("status", input); } else { return this.a.call("settings", input); }
  }
  async patch(input: { s?: string }): Promise<unknown> { return "s" in input ? this.a.call("p", input) : this.a.call("q", input); }
}
TS
expect "boundaries: one call per path (oneOf dispatch by if/else or ?:) passes" 0 "$ci/check-boundaries.sh" "$tmp/ok6"
else
  echo "skip - boundaries: controller-call rule self-tests (no node/typescript here; test:node enforces the rule)"
fi

# --- check-migrations (throwaway repo) ---
repo="$tmp/repo"; mkdir -p "$repo/services/files/db/migrations"; cp "$ci/check-migrations.sh" "$tmp/check-migrations.sh"
(
  cd "$repo" && git init -q -b main && git config user.email t@t && git config user.name t
  echo "CREATE TABLE a();" > services/files/db/migrations/V1__a.sql && git add . && git commit -qm base
  git checkout -qb feature
)
(cd "$repo" && echo "CREATE TABLE b();" > services/files/db/migrations/V2__b.sql && git add . && git commit -qm add)
expect "migrations: adding a new file passes" 0 bash -c "cd '$repo' && '$tmp/check-migrations.sh' main"
(cd "$repo" && echo "-- edited" >> services/files/db/migrations/V1__a.sql && git commit -qam edit)
expect "migrations: editing committed file fails" 1 bash -c "cd '$repo' && '$tmp/check-migrations.sh' main"
repo2="$tmp/repo2"; mkdir -p "$repo2/services/registry/src/main/resources/db/migration"
(
  cd "$repo2" && git init -q -b main && git config user.email t@t && git config user.name t
  echo "SELECT 1;" > services/registry/src/main/resources/db/migration/R__seed.sql && git add . && git commit -qm base
  git checkout -qb feature
  echo "SELECT 2;" > services/registry/src/main/resources/db/migration/R__seed.sql && git commit -qam edit
)
expect "migrations: editing a repeatable R__ file passes (ADR-0017)" 0 bash -c "cd '$repo2' && '$tmp/check-migrations.sh' main"
(cd "$repo2" && git rm -q services/registry/src/main/resources/db/migration/R__seed.sql && git commit -qm remove)
expect "migrations: deleting a repeatable R__ file fails" 1 bash -c "cd '$repo2' && '$tmp/check-migrations.sh' main"

# --- resource budget ---
expect "budget: compliant manifests pass" 0 "$ci/check-resource-budget.sh" "$here/fixtures/prod"
expect "budget: missing limits / over budget fail" 1 "$ci/check-resource-budget.sh" "$here/fixtures/dev"

# --- layer sizes (NFR-15): needs a local Docker daemon; FROM scratch images, nothing is pulled ---
if docker info >/dev/null 2>&1 && command -v jq >/dev/null; then
  small="$tmp/small"; big="$tmp/big"; mkdir -p "$small" "$big"
  head -c 1024 /dev/urandom > "$small/blob"
  head -c 96000000 /dev/urandom > "$big/blob"   # random data does not compress: one ~96 MB pushed layer
  printf 'FROM scratch\nCOPY blob /blob\n' > "$small/Dockerfile"; cp "$small/Dockerfile" "$big/Dockerfile"
  docker build -q -t aegis-ci-selftest:small "$small" >/dev/null && docker build -q -t aegis-ci-selftest:big "$big" >/dev/null
  expect "layer sizes: small layer passes" 0 "$ci/check-layer-sizes.sh" aegis-ci-selftest:small
  expect "layer sizes: 96 MB incompressible layer fails" 1 "$ci/check-layer-sizes.sh" aegis-ci-selftest:big
  docker image rm -f aegis-ci-selftest:small aegis-ci-selftest:big >/dev/null 2>&1 || true
else
  echo "skip - layer sizes (no Docker daemon or jq)"
fi

# --- tests/security/netpol.sh (stub kubectl: no cluster; the probe's results come from $NETPOL_LOGS) ---
np="$tmp/netpol"; mkdir -p "$np/bin"
cat > "$np/bin/kubectl" <<'STUB'
#!/usr/bin/env bash
for a in "$@"; do case "$a" in
  deployment) echo "${NETPOL_IMAGE:-registry.example/aegispulse/gateway@sha256:$(printf 'a%.0s' {1..64})}"; exit 0 ;;
  svc) [[ " $* " == *" aegispulse-dev "* ]] && printf 'aegispulse-postgres 5432 \naegispulse-gateway 8080 \n'; exit 0 ;;
  apply) cat >/dev/null; exit 0 ;;
  delete|wait) exit 0 ;;
  logs) cat "$NETPOL_LOGS"; exit 0 ;;
esac; done
STUB
chmod +x "$np/bin/kubectl"
probe_ok='PROBE control/kube-dns:53 connected
PROBE aegispulse-dev/aegispulse-postgres:5432 timeout
PROBE aegispulse-dev/aegispulse-gateway:8080 ECONNREFUSED
PROBE aegispulse/aegispulse-postgres nxdomain
PROBE aegispulse/aegispulse-mongo nxdomain
PROBE aegispulse/aegispulse-redis nxdomain
PROBE aegispulse/aegispulse-objectstore nxdomain
PROBE aegispulse/aegispulse-gateway nxdomain
PROBE aegispulse/aegispulse-registry nxdomain
PROBE aegispulse/aegispulse-cases nxdomain
PROBE internet/1.1.1.1:443 timeout
PROBE platform/rabbitmq:5672 connected'
printf '%s\n' "$probe_ok" > "$np/ok"
sed 's|aegispulse-dev/aegispulse-postgres:5432 timeout|aegispulse-dev/aegispulse-postgres:5432 connected|' "$np/ok" > "$np/leak"
sed 's|internet/1.1.1.1:443 timeout|internet/1.1.1.1:443 connected|' "$np/ok" > "$np/egress"
sed 's|control/kube-dns:53 connected|control/kube-dns:53 timeout|' "$np/ok" > "$np/nocontrol"
grep -v 'gateway:8080' "$np/ok" > "$np/missing"
netpol() { PATH="$np/bin:$PATH" NETPOL_LOGS="$np/$1" "$ci/../tests/security/netpol.sh" dev; }
expect "netpol: all forbidden connections refused passes" 0 netpol ok
expect "netpol: a reachable data store fails" 1 netpol leak
expect "netpol: open internet egress fails" 1 netpol egress
expect "netpol: positive control down is inconclusive, not a pass" 1 netpol nocontrol
expect "netpol: a target without a probe result fails" 1 netpol missing
{ echo "EARLY internet/1.1.1.1:443 connected"; cat "$np/ok"; } > "$np/window"
expect "netpol: reachable only in the first seconds, refused after settling, passes" 0 netpol window
expect "netpol: ...and the start-up window is reported, not hidden" 0 sh -c "PATH='$np/bin':\"\$PATH\" NETPOL_LOGS='$np/window' '$ci/../tests/security/netpol.sh' dev | grep -q '^window '"
expect "netpol: unpinned probe image fails" 1 env NETPOL_IMAGE=registry.example/gateway:1 PATH="$np/bin:$PATH" NETPOL_LOGS="$np/ok" "$ci/../tests/security/netpol.sh" dev
expect "netpol: usage" 2 "$ci/../tests/security/netpol.sh" staging

# --- check-sast-reports (GitLab analyzer report gate) ---
sr="$tmp/sast"; mkdir -p "$sr"
rep() { # rep <file> <scan type> <status> <severity|-> [rule]
  python3 -c '
import json, sys
f, kind, status, sev = sys.argv[1:5]; rule = sys.argv[5] if len(sys.argv) > 5 else "rule-1"
vulns = [] if sev == "-" else [{"id": "x", "name": "n", "severity": sev, "identifiers": [{"type": "semgrep_id", "value": rule}], "location": {"file": "a.ts", "start_line": 3}}]
json.dump({"scan": {"type": kind, "status": status, "analyzer": {"id": "a"}}, "vulnerabilities": vulns}, open(f, "w"))' "$@"
}
rep "$sr/clean.json" sast success -; rep "$sr/medium.json" sast success Medium; rep "$sr/high.json" sast success High
rep "$sr/crit.json" sast success Critical; rep "$sr/failed.json" sast failure -; rep "$sr/secret-low.json" secret_detection success Low
rep "$sr/high-exc.json" sast success High gitlab.rule-x; rep "$sr/secret-exc.json" secret_detection success Low gitlab.rule-x
printf 'gitlab.rule-x exp:2999-01-01 # ticket: #1 test\n' > "$sr/exc"; printf 'gitlab.rule-x exp:2000-01-01 # ticket: #1 test\n' > "$sr/exc-old"
expect "sast-gate: clean and medium-only reports pass" 0 "$ci/check-sast-reports.sh" "$sr/clean.json" "$sr/medium.json"
expect "sast-gate: a High finding fails" 1 "$ci/check-sast-reports.sh" "$sr/clean.json" "$sr/high.json"
expect "sast-gate: a Critical finding fails" 1 "$ci/check-sast-reports.sh" "$sr/crit.json"
expect "sast-gate: a missing report fails (analyzer did not run)" 1 "$ci/check-sast-reports.sh" "$sr/clean.json" "$sr/absent.json"
expect "sast-gate: a failed scan fails" 1 "$ci/check-sast-reports.sh" "$sr/failed.json"
expect "sast-gate: any secret finding fails" 1 "$ci/check-sast-reports.sh" "$sr/secret-low.json"
expect "sast-gate: a live exception admits its High finding" 0 env SAST_EXCEPTIONS_FILE="$sr/exc" "$ci/check-sast-reports.sh" "$sr/high-exc.json"
expect "sast-gate: an expired exception does not" 1 env SAST_EXCEPTIONS_FILE="$sr/exc-old" "$ci/check-sast-reports.sh" "$sr/high-exc.json"
expect "sast-gate: secrets cannot be excepted" 1 env SAST_EXCEPTIONS_FILE="$sr/exc" "$ci/check-sast-reports.sh" "$sr/secret-exc.json"
printf 'gitlab.rule-x@a.ts exp:2999-01-01 # ticket: #1 test\n' > "$sr/exc-file"; printf 'gitlab.rule-x@b.ts exp:2999-01-01 # ticket: #1 test\n' > "$sr/exc-other"
expect "sast-gate: a file-scoped exception admits the finding in that file" 0 env SAST_EXCEPTIONS_FILE="$sr/exc-file" "$ci/check-sast-reports.sh" "$sr/high-exc.json"
expect "sast-gate: a file-scoped exception does not cover another file" 1 env SAST_EXCEPTIONS_FILE="$sr/exc-other" "$ci/check-sast-reports.sh" "$sr/high-exc.json"
expect "exceptions: rule@file entries validate" 0 "$ci/check-exceptions.sh" "$sr/exc-file"
expect "sast-gate: usage" 2 "$ci/check-sast-reports.sh"

# --- rollback-drill preconditions (no cluster needed for these outcomes) ---
rd="$tmp/drill"; mkdir -p "$rd/repo/ci-out/releases/dev"
cp -R "$ci" "$rd/repo/ci"
rel() { printf '{"env":"dev","sha":"%s","registry":"r.example/a","images":{"gateway":"sha256:%s"}}' "$1" "$(printf "$2%.0s" {1..64})"; }
expect "rollback-drill: missing current release fails" 1 "$rd/repo/ci/rollback-drill.sh" dev
rel cur a > "$rd/repo/ci-out/releases/dev/latest.json"
expect "rollback-drill: no previous release is 'nothing to drill' (2), not a pass" 2 "$rd/repo/ci/rollback-drill.sh" dev
rel old a > "$rd/repo/ci-out/releases/dev/previous.json"
expect "rollback-drill: identical digests are 'nothing to drill' (2)" 2 "$rd/repo/ci/rollback-drill.sh" dev
rel old b > "$rd/repo/ci-out/releases/dev/previous.json"
expect "rollback-drill: differing release without deployer token fails at login" 2 env -u AEGIS_DEPLOY_SA_TOKEN_DEV "$rd/repo/ci/rollback-drill.sh" dev
expect "rollback-drill: usage" 2 "$rd/repo/ci/rollback-drill.sh" staging

# --- scan-trivy reuse (slice 10e; stub trivy/syft count their calls, no registry) ---
st="$tmp/scan"; mkdir -p "$st/repo/ci-out/digests" "$st/bin"
cp -R "$ci" "$st/repo/ci"; printf '# none\n' > "$st/repo/.trivyignore"
cat > "$st/bin/trivy" <<'STUB'
#!/usr/bin/env bash
[[ "$*" == *--download-db-only* ]] && exit 0
echo x >> "$SCAN_CALLS"
out=""; prev=""; for a in "$@"; do [[ "$prev" == --output ]] && out="$a"; prev="$a"; done
if [[ "${SCAN_VULN:-0}" == 1 ]]; then
  printf '{"Results":[{"Target":"t","Vulnerabilities":[{"Severity":"HIGH","VulnerabilityID":"CVE-1","PkgName":"p"}]}]}' > "$out"; exit 1
fi
printf '{"Results":[]}' > "$out"
STUB
cat > "$st/bin/syft" <<'STUB'
#!/usr/bin/env bash
for a in "$@"; do [[ "$a" == cyclonedx-json=* ]] && printf '{"bomFormat":"CycloneDX"}' > "${a#cyclonedx-json=}"; done
STUB
chmod +x "$st/bin/trivy" "$st/bin/syft"
digest() { printf 'sha256:%s' "$(printf "$1%.0s" {1..64})" > "$st/repo/ci-out/digests/gateway"; }
scan() { env PATH="$st/bin:$PATH" SCAN_CALLS="$st/calls" CI_REGISTRY=r CI_REGISTRY_USER=u CI_REGISTRY_PASSWORD=p \
  CI_REGISTRY_IMAGE=r/a "$@" "$st/repo/ci/scan-trivy.sh" gateway; }
calls() { wc -l < "$st/calls" 2>/dev/null | tr -d ' ' || echo 0; }
digest a
expect "scan-trivy: first scan of a digest scans" 0 scan
expect "scan-trivy: an unchanged digest that passed is reused (no rescan)" 0 scan
expect "scan-trivy: exactly one trivy run for two passes" 0 test "$(calls)" = 1
expect "scan-trivy: the reused run still yields report and SBOM" 0 test -s "$st/repo/ci-out/sbom/gateway.cdx.json"
expect "scan-trivy: REBUILD_ALL forces a rescan" 0 scan REBUILD_ALL=1
digest b
expect "scan-trivy: a vulnerable new digest fails" 1 scan SCAN_VULN=1
expect "scan-trivy: a failed digest is not cached (still fails)" 1 scan SCAN_VULN=1
expect "scan-trivy: failures always rescan" 0 test "$(calls)" = 4
expect "scan-trivy: bad image name" 2 env PATH="$st/bin:$PATH" CI_REGISTRY=r CI_REGISTRY_USER=u CI_REGISTRY_PASSWORD=p CI_REGISTRY_IMAGE=r/a "$st/repo/ci/scan-trivy.sh" "../x"

# --- ZAP exceptions (IGNORE lines of ci/zap-rules.tsv) ---
zr="$tmp/zap"; mkdir -p "$zr"
printf '# c\n10020\tIGNORE\t(X-Frame) exp:2999-01-01 # ticket: #1 why\n10021\tWARN\tnot an exception\n' > "$zr/ok-zap-rules.tsv"
printf '10020\tIGNORE\tno expiry\n' > "$zr/bad-zap-rules.tsv"
printf '10020\tIGNORE\t(X) exp:2000-01-01 # ticket: #1 old\n' > "$zr/old-zap-rules.tsv"
expect "zap exceptions: dated, ticketed IGNORE passes" 0 "$ci/check-exceptions.sh" "$zr/ok-zap-rules.tsv"
expect "zap exceptions: IGNORE without expiry fails" 1 "$ci/check-exceptions.sh" "$zr/bad-zap-rules.tsv"
expect "zap exceptions: expired IGNORE fails" 1 "$ci/check-exceptions.sh" "$zr/old-zap-rules.tsv"
expect "zap exceptions: the shipped rules file validates" 0 "$ci/check-exceptions.sh" "$ci/zap-rules.tsv"
expect_says "scan-zap: refuses to run outside the ZAP image" 1 "inside the ZAP image" "$ci/scan-zap.sh" prod
expect "scan-zap: an unknown environment is a usage error" 2 "$ci/scan-zap.sh" staging

# --- sign.sh (stub cosign records its arguments; no registry) ---
sg="$tmp/sign"; mkdir -p "$sg/repo/ci-out/digests" "$sg/bin"
cp -R "$ci" "$sg/repo/ci"; printf 'gateway\tx\tx\nevents\tx\tx\n' > "$sg/repo/ci/images.tsv"
for n in gateway events; do printf 'sha256:%s' "$(printf 'a%.0s' {1..64})" > "$sg/repo/ci-out/digests/$n"; done
cat > "$sg/bin/cosign" <<'STUB'
#!/usr/bin/env bash
[[ "$1" == login ]] && { cat >/dev/null; exit 0; }
echo "$*" >> "$SIGN_LOG"
[[ "$1" == verify-attestation ]] && exit "${ATTESTED:-1}" # 1 = the digest carries no attestation yet
[[ "$1" == verify ]] && exit "${SIGNED:-1}" # 1 = the digest carries no signature yet
[[ "$1" == attest && "${ATTEST_FAIL:-0}" == 1 ]] && exit 1
[[ "${SIGN_FAIL:-0}" == 1 ]] && exit 1
exit 0
STUB
chmod +x "$sg/bin/cosign"
signrun() { env PATH="$sg/bin:$PATH" SIGN_LOG="$sg/log" CI_REGISTRY=r CI_REGISTRY_USER=u CI_REGISTRY_PASSWORD=p CI_REGISTRY_IMAGE=r/a "$@" "$sg/repo/ci/sign.sh"; }
keys=(COSIGN_PRIVATE_KEY=k COSIGN_PASSWORD=pw COSIGN_PUBLIC_KEY=pub)
expect_says "sign: every deployed digest is signed; no SBOM here means no attestation" 0 "2 image digest(s) carry a signature (2 new); SBOM attestations: 0 new, 0 already present" signrun "${keys[@]}"
expect "sign: keyed, no transparency log, one call per image" 0 test "$(grep -c -- '^sign --yes --use-signing-config=false --tlog-upload=false --key env://COSIGN_PRIVATE_KEY' "$sg/log")" = 2
expect "sign: missing key refuses" 1 signrun
expect "sign: a missing public key refuses (the attestation check needs it)" 1 signrun COSIGN_PRIVATE_KEY=k COSIGN_PASSWORD=pw
expect "sign: a failed signature fails the job" 1 signrun "${keys[@]}" SIGN_FAIL=1
: > "$sg/log"
expect_says "sign: a digest that already carries a valid signature is not signed again" 0 "carry a signature (0 new)" signrun "${keys[@]}" SIGNED=0
expect "sign: no second signature was written" 1 grep -q '^sign ' "$sg/log"
mkdir -p "$sg/repo/ci-out/sbom"; echo '{"bomFormat":"CycloneDX"}' > "$sg/repo/ci-out/sbom/gateway.cdx.json"; : > "$sg/log"
expect_says "sign: a scanned image's SBOM is attested" 0 "SBOM attestations: 1 new, 0 already present" signrun "${keys[@]}"
expect "sign: the attestation is a keyed CycloneDX predicate on the digest" 0 grep -q -- "^attest --yes --use-signing-config=false --tlog-upload=false --key env://COSIGN_PRIVATE_KEY --type cyclonedx --predicate ci-out/sbom/gateway.cdx.json r/a/gateway@sha256:" "$sg/log"
: > "$sg/log"
expect_says "sign: a digest that already carries an attestation is not attested again" 0 "SBOM attestations: 0 new, 1 already present" signrun "${keys[@]}" ATTESTED=0
expect "sign: no second attestation was written" 1 grep -q '^attest ' "$sg/log"
expect_says "sign: a failed attestation fails the job" 1 "SBOM attestation of gateway failed" signrun "${keys[@]}" ATTEST_FAIL=1

# --- release-record.sh (ADR-0026): sign, store, read back; a prod deploy accepts only a verified record ---
# The store is a directory behind file:// URLs. Needs a real cosign (local runs; the pipeline proves it in
# record:dev:release, which reads its own upload back). Without cosign the cases are reported as skipped, not passed.
if command -v cosign >/dev/null 2>&1; then
  rr="$tmp/rr"; sha="$(printf 'a1%.0s' {1..20})"; other="$(printf 'b2%.0s' {1..20})"
  store="$rr/api/projects/1/packages/generic/aegispulse-release"
  mkdir -p "$rr/repo" "$rr/keys" "$rr/keys2" "$store/$sha" "$store/$other"
  cp -R "$ci" "$rr/repo/ci"
  (cd "$rr/keys" && COSIGN_PASSWORD="selftest-only" cosign generate-key-pair >/dev/null 2>&1)
  (cd "$rr/keys2" && COSIGN_PASSWORD="selftest-only" cosign generate-key-pair >/dev/null 2>&1)
  mkdir -p "$rr/repo/ci-out/releases/dev" "$rr/repo/ci-out/verified/dev"
  python3 - "$rr/repo" "$sha" <<'RELEASE'
import json, sys
from pathlib import Path
repo, sha = Path(sys.argv[1]), sys.argv[2]
names = [l.split("\t")[0] for l in (repo / "ci/images.tsv").read_text().splitlines() if l.strip() and not l.startswith("#")]
images = {n: "sha256:" + f"{i:064x}" for i, n in enumerate(names)}
(repo / "ci-out/releases/dev/latest.json").write_text(json.dumps({"env": "dev", "sha": sha[:8], "registry": "r/a", "images": images}))
RELEASE
  rrrun() { # rrrun <sha> <key dir> <cmd>
    env CI_API_V4_URL="file://$rr/api" CI_PROJECT_ID=1 CI_JOB_TOKEN=t CI_COMMIT_SHA="$1" CI_PIPELINE_ID=9 CI_REGISTRY_IMAGE=r/a \
      COSIGN_PASSWORD="selftest-only" COSIGN_PRIVATE_KEY="$(cat "$2/cosign.key")" COSIGN_PUBLIC_KEY="$(cat "$2/cosign.pub")" \
      "$rr/repo/ci/release-record.sh" "$3" dev
  }
  for c in smoke netpol; do echo "$sha 1" > "$rr/repo/ci-out/verified/dev/$c"; done
  expect_says "release-record: nothing is recorded while a verification is missing (exit 2)" 2 "no pass recorded for zap" rrrun "$sha" "$rr/keys" publish
  expect "release-record: and nothing was stored" 1 test -e "$store/$sha/dev.json"
  echo "$sha 3" > "$rr/repo/ci-out/verified/dev/zap"
  expect_says "release-record: publish signs, stores, reads back and verifies" 0 "read back and verified" rrrun "$sha" "$rr/keys" publish
  rm -rf "$rr/repo/ci-out/digests"; mkdir -p "$rr/repo/ci-out/digests"; echo stale > "$rr/repo/ci-out/digests/not-an-image"
  expect "release-record: fetch verifies and writes the digests" 0 rrrun "$sha" "$rr/keys" fetch
  expect "release-record: fetch replaces whatever digests a job brought" 1 test -e "$rr/repo/ci-out/digests/not-an-image"
  expect "release-record: one digest per image" 0 test "$(find "$rr/repo/ci-out/digests" -type f | wc -l | tr -d ' ')" = "$(grep -vc '^#' "$ci/images.tsv")"
  expect_says "release-record: a commit without a record is refused" 1 "has not passed dev verification" rrrun "$other" "$rr/keys" fetch
  expect_says "release-record: a record signed with another key is refused" 1 "signature check failed" rrrun "$sha" "$rr/keys2" fetch
  cp "$store/$sha/"dev.* "$store/$other/"
  expect_says "release-record: another commit's record (valid signature) is refused" 1 "the record is for commit a1a1a1a1, not b2b2b2b2" rrrun "$other" "$rr/keys" fetch
  rm -rf "$rr/repo/ci-out/digests"
  sed -i.bak 's/"zap": "3"/"zap": "4"/' "$store/$sha/dev.json"
  expect_says "release-record: a record changed after signing is refused" 1 "signature check failed" rrrun "$sha" "$rr/keys" fetch
  expect "release-record: a refused fetch writes no digests" 1 test -e "$rr/repo/ci-out/digests/gateway"
elif [[ -n "${CI:-}" ]]; then # the pipeline installs cosign for check:guardrails: never skip there
  fail=$((fail+1)); echo "FAIL - release-record: cosign is missing in CI (12 cases not run)"
else
  echo "skip - release-record: cosign is not installed here (12 cases not run)"
fi

# --- smoke-prod.sh (read-only prod check): a stub API on localhost and a stub kubectl ---
sp="$tmp/sp"; mkdir -p "$sp/repo/ci-out/releases/prod" "$sp/bin"
cp -R "$ci" "$sp/repo/ci"; echo ca > "$sp/ca.crt"
cat > "$sp/server.py" <<'SERVER'
import http.server, sys
mode = sys.argv[2]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        routes = {"/livez": (200, '{"status":"ok"}'), "/readyz": (200, '{"ready":true,"phase":"running","checks":[]}'),
                  "/v1/cases": (401, '{"error":{"code":"UNAUTHORIZED"}}'), "/": (200, "<title>AegisPulse</title>")}
        if mode == "open": routes["/v1/cases"] = (200, '{"data":[]}')
        code, body = routes.get(self.path, (404, "no"))
        self.send_response(code); self.end_headers(); self.wfile.write(body.encode())
server = http.server.HTTPServer(("127.0.0.1", 0), H)
open(sys.argv[1], "w").write(str(server.server_address[1]))
server.serve_forever()
SERVER
cat > "$sp/bin/kubectl" <<'STUB'
#!/usr/bin/env bash
case "$*" in
  *"auth can-i"*) exit 0 ;;
  *"get deployments,cronjobs -o json"*) cat "$KUBE_FIXTURE" ;;
  *) echo "unexpected kubectl call: $*" >&2; exit 1 ;;
esac
STUB
chmod +x "$sp/bin/kubectl"
d1="sha256:$(printf '1%.0s' {1..64})"; d2="sha256:$(printf '2%.0s' {1..64})"
echo "{\"env\":\"prod\",\"sha\":\"abc12345\",\"registry\":\"r/a\",\"images\":{\"gateway\":\"$d1\",\"scheduler-trigger\":\"$d2\"}}" > "$sp/release.json"
workloads() { # workloads <gateway digest> <available replicas>
  cat <<JSON
{"items":[
 {"kind":"Deployment","metadata":{"name":"aegispulse-gateway"},"spec":{"replicas":2,"template":{"spec":{"containers":[{"name":"app","image":"r/a/gateway@$1"},{"name":"sidecar","image":"other/x:1"}]}}},"status":{"availableReplicas":$2,"updatedReplicas":2}},
 {"kind":"CronJob","metadata":{"name":"aegispulse-trigger"},"spec":{"jobTemplate":{"spec":{"template":{"spec":{"containers":[{"name":"job","image":"r/a/scheduler-trigger@$d2"}]}}}}}}
]}
JSON
}
workloads "$d1" 2 > "$sp/ok.json"; workloads "$d2" 2 > "$sp/wrong.json"; workloads "$d1" 1 > "$sp/unavailable.json"; echo '{"items":[]}' > "$sp/empty.json"
sprun() { # sprun <port file> <fixture>
  env PATH="$sp/bin:$PATH" AEGIS_DEPLOY_SA_TOKEN_PROD=t K8S_CA_CERT="$sp/ca.crt" KUBE_FIXTURE="$2" \
    SMOKE_API_URL="http://127.0.0.1:$(cat "$1")" SMOKE_CONSOLE_URL="http://127.0.0.1:$(cat "$1")" "$sp/repo/ci/smoke-prod.sh"
}
python3 "$sp/server.py" "$sp/port" closed & sp_pid=$!
python3 "$sp/server.py" "$sp/port-open" open & sp_open_pid=$!
for _ in $(seq 1 50); do [[ -s "$sp/port" && -s "$sp/port-open" ]] && break; sleep 0.1; done
expect "smoke-prod: refuses to run without deploy:prod's release file" 1 sprun "$sp/port" "$sp/ok.json"
cp "$sp/release.json" "$sp/repo/ci-out/releases/prod/latest.json"
expect_says "smoke-prod: healthy prod running the promoted digests passes" 0 "2 containers run the promoted digests" sprun "$sp/port" "$sp/ok.json"
expect_says "smoke-prod: a workload on another digest fails" 1 "not in the promoted release" sprun "$sp/port" "$sp/wrong.json"
expect_says "smoke-prod: a Deployment that is not fully available fails" 1 "1 of 2 available" sprun "$sp/port" "$sp/unavailable.json"
expect_says "smoke-prod: an empty namespace fails" 1 "no AegisPulse workload" sprun "$sp/port" "$sp/empty.json"
expect_says "smoke-prod: an API that answers without a token fails" 1 "api refuses a request without a token" sprun "$sp/port-open" "$sp/ok.json"
kill "$sp_pid" "$sp_open_pid" 2>/dev/null; wait "$sp_pid" "$sp_open_pid" 2>/dev/null

# --- coverage-carry (SonarQube coverage stays complete in partial pipelines) ---
cc="$tmp/cc"; mkdir -p "$cc/fresh/node" "$cc/kept/java"
echo n1 > "$cc/fresh/node/a.lcov"; echo j-old > "$cc/kept/java/registry.xml"
expect "coverage-carry: runs" 0 "$ci/coverage-carry.sh" "$cc/fresh" "$cc/kept"
expect "coverage-carry: fresh reports are kept for later pipelines" 0 test "$(cat "$cc/kept/node/a.lcov")" = n1
expect "coverage-carry: a runtime without fresh reports uses its kept ones" 0 test "$(cat "$cc/fresh/java/registry.xml")" = j-old
expect "coverage-carry: a runtime with neither gets nothing" 1 test -e "$cc/fresh/python"
rm -rf "$cc/fresh"; mkdir -p "$cc/fresh/node"; echo n2 > "$cc/fresh/node/b.lcov"
expect "coverage-carry: second run" 0 "$ci/coverage-carry.sh" "$cc/fresh" "$cc/kept"
expect "coverage-carry: fresh reports replace the kept set (no stale file left)" 1 test -e "$cc/kept/node/a.lcov"

# --- extract_kept_coverage (the previous pipeline's kept reports, from an untrusted archive) ---
kz="$tmp/kz"; mkdir -p "$kz"
python3 - "$kz/a.zip" <<'PY'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    z.writestr("ci-out/coverage-kept/java/registry.xml", "<j/>")
    z.writestr("ci-out/coverage-kept/node/a.lcov", "SF:x")
    z.writestr("ci-out/coverage-kept/java/../../../escape.txt", "no")
    z.writestr("ci-out/coverage-kept/ruby/x.xml", "no")
    z.writestr("ci-out/other/secret.txt", "no")
PY
expect "kept-coverage: extracts" 0 python3 "$ci/lib/extract_kept_coverage.py" "$kz/a.zip" "$kz/out"
expect "kept-coverage: runtime reports are written" 0 test "$(cat "$kz/out/java/registry.xml")" = "<j/>"
expect "kept-coverage: only the expected files (no traversal, no other paths)" 0 test "$(find "$kz" -type f | grep -vc 'a.zip')" = 2
echo "not a zip" > "$kz/bad.zip"
expect "kept-coverage: a bad archive exits 1" 1 python3 "$ci/lib/extract_kept_coverage.py" "$kz/bad.zip" "$kz/out2"

echo; echo "ci self-tests: $pass passed, $fail failed"
[[ $fail -eq 0 ]]
