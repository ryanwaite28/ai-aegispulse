#!/usr/bin/env bash
# PROJECT.md §3 supply chain / §9.2: blocking gate over the GitLab analyzer reports (SAST = Semgrep, IaC SAST = KICS,
# Secret Detection). The analyzer jobs are allow_failure templates that never fail on findings, so this job does.
#   ci/check-sast-reports.sh <report.json>...
# Fails (exit 1) when a report is missing or unreadable (an analyzer that did not run is not a pass), when a report's
# scan status is not "success", or on any Critical/High finding not listed in .sast-exceptions. Secret Detection
# findings fail at every severity. .sast-exceptions entries use the .trivyignore format, `<id> exp:YYYY-MM-DD # ticket:
# <ref> <why>`, where <id> is the finding's identifier value (e.g. a Semgrep rule id or KICS query id), validated by
# ci/check-exceptions.sh. `<id>@<path>` scopes an exception to one file (preferred: a rule-wide exception would also
# hide future real findings). Prints one line per blocking finding (rule, file:line, severity), never secret values.
set -euo pipefail
[[ $# -ge 1 ]] || { echo "usage: $0 <gl-report.json>..." >&2; exit 2; }
exceptions="${SAST_EXCEPTIONS_FILE:-.sast-exceptions}"
python3 - "$exceptions" "$@" <<'PY'
import datetime, json, os, re, sys
exc_file, reports = sys.argv[1], sys.argv[2:]
today = datetime.date.today().isoformat()
excepted: set[tuple[str, str | None]] = set()  # (identifier, file or None for rule-wide)
if os.path.exists(exc_file):
    for line in open(exc_file):
        m = re.match(r"^(\S+)\s+exp:(\d{4}-\d{2}-\d{2})\b", line)
        if m and m.group(2) > today:  # same rule as ci/check-exceptions.sh: expired on its exp: day
            ident, _, path = m.group(1).partition("@")
            excepted.add((ident, path or None))
blocking, problems, total = [], [], 0
for path in reports:
    try:
        rep = json.load(open(path))
    except (OSError, ValueError) as e:
        problems.append(f"{path}: missing or unreadable ({e.__class__.__name__}); the analyzer did not produce a report")
        continue
    scan = rep.get("scan") or {}
    status = scan.get("status")
    if status != "success":
        problems.append(f"{path}: scan status {status!r}" + "".join(f" | {m.get('value','')[:200]}" for m in scan.get("messages") or [] if m.get("level") == "fatal"))
    kind = (scan.get("type") or "").lower()
    analyzer = (scan.get("analyzer") or {}).get("id", "?")
    for v in rep.get("vulnerabilities") or []:
        total += 1
        sev = (v.get("severity") or "Unknown").capitalize()
        ids = {i.get("value") for i in v.get("identifiers") or []} | {v.get("cve"), v.get("id")}
        file = (v.get("location") or {}).get("file")
        hit = any(i in ids and (p is None or p == file) for i, p in excepted)
        if hit and kind != "secret_detection":  # a leaked secret is rotated, never excepted
            continue
        if kind == "secret_detection" or sev in ("Critical", "High"):
            loc = v.get("location") or {}
            where = f"{loc.get('file', '?')}:{loc.get('start_line', '?')}"
            rule = next((i.get("value") for i in v.get("identifiers") or [] if i.get("value")), "?")
            blocking.append(f"{analyzer:<10} {sev:<8} {rule}  {where}  {(v.get('name') or '')[:90]}")
for p in problems:
    print(f"sast-gate: {p}", file=sys.stderr)
for b in blocking:
    print(f"  BLOCK {b}")
print(f"sast-gate: {len(reports)} report(s), {total} finding(s), {len(blocking)} blocking")
sys.exit(1 if problems or blocking else 0)
PY
