"""Publish CI results to the shared homelab services (ADR-0024). Reporting only: never a quality gate.

  python3 ci/lib/report_upload.py allure      [results files or dirs...]   default: ci-out/junit
  python3 ci/lib/report_upload.py defectdojo                               reports found under the default paths

Allure (allure-docker-service): JUnit XML from the unit/component suites becomes one execution of project
ALLURE_PROJECT_ID per pipeline. Credentials ALLURE_SECURITY_USER / ALLURE_SECURITY_PASS.
DefectDojo: each security report is re-imported (reimport-scan, auto_create_context) as its own test in the engagement
"CI <branch>" of product DEFECTDOJO_PRODUCT, so a finding absent from the next report is closed there. Credential
DEFECTDOJO_API_KEY. Secret Detection reports are uploaded without source extracts (a secret value never leaves CI).

Credentials come from the environment only (GitLab masked variables; never argv, never printed). Exit codes:
0 published · 1 a service call failed · 2 not configured (missing credentials) or nothing to publish.
"""

from __future__ import annotations

import argparse
import base64
import contextlib
import http.cookiejar
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import infisical_secrets  # sibling module; ci/lib is not a package

UA = "aegispulse-ci/1.0"
ALLURE_BATCH_BYTES = 20 * 1024 * 1024


class ServiceError(Exception):
    pass


@dataclass(frozen=True)
class Response:
    status: int
    body: bytes
    headers: Mapping[str, str]


Transport = Callable[[str, str, Mapping[str, str], bytes | None], Response]


def urllib_transport() -> Transport:
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))

    def call(method: str, url: str, headers: Mapping[str, str], body: bytes | None) -> Response:
        hdrs = {"User-Agent": UA, **headers}
        if "X-CSRF-TOKEN" in hdrs and hdrs["X-CSRF-TOKEN"] == "":
            hdrs["X-CSRF-TOKEN"] = next((c.value or "" for c in jar if c.name == "csrf_access_token"), "")
        if urllib.parse.urlsplit(url).scheme not in ("http", "https"):
            raise ServiceError(f"refusing non-HTTP URL scheme: {url.split(':', 1)[0]}")
        req = urllib.request.Request(url, data=body, method=method, headers=hdrs)  # noqa: S310 (scheme checked above)
        try:
            with opener.open(req, timeout=300) as r:
                return Response(r.status, r.read(), dict(r.headers))
        except urllib.error.HTTPError as e:
            return Response(e.code, e.read(), dict(e.headers or {}))

    return call


def _check(resp: Response, what: str) -> Response:
    if resp.status >= 300:
        detail = resp.body[:300].decode("utf-8", "replace").replace("\n", " ")
        raise ServiceError(f"{what}: HTTP {resp.status} {detail}")
    return resp


# --- Allure -------------------------------------------------------------------------------------------------------
def collect_results(paths: Iterable[str]) -> list[Path]:
    files: list[Path] = []
    for p in map(Path, paths):
        if p.is_dir():
            files += sorted(f for f in p.rglob("*") if f.is_file() and f.suffix in (".xml", ".json", ".properties"))
        elif p.is_file():
            files.append(p)
    return files


def result_batches(files: list[Path], root_names: bool = True) -> list[list[dict[str, str]]]:
    """JSON entries for send-results, unique file names (Allure keys results by file name), <= ALLURE_BATCH_BYTES."""
    batches: list[list[dict[str, str]]] = [[]]
    size = 0
    seen: set[str] = set()
    for f in files:
        name = "-".join(f.parts[-2:]) if root_names else f.name
        base, n = name, 1
        while name in seen:
            n += 1
            name = f"{n}-{base}"
        seen.add(name)
        content = base64.b64encode(f.read_bytes()).decode()
        if size and size + len(content) > ALLURE_BATCH_BYTES:
            batches.append([])
            size = 0
        batches[-1].append({"file_name": name, "content_base64": content})
        size += len(content)
    return batches if batches[0] else []


def executor_json(env: Mapping[str, str]) -> dict[str, str]:
    return {
        "name": "GitLab CI",
        "type": "gitlab",
        "url": env.get("CI_SERVER_URL", ""),
        "buildOrder": env.get("CI_PIPELINE_IID", ""),
        "buildName": f"pipeline {env.get('CI_PIPELINE_ID', 'local')} ({env.get('CI_COMMIT_REF_NAME', '')})",
        "buildUrl": env.get("CI_PIPELINE_URL", ""),
        "reportName": "AegisPulse unit and component tests",
    }


def publish_allure(env: Mapping[str, str], paths: list[str], call: Transport, log: Callable[[str], None]) -> int:
    user, password = env.get("ALLURE_SECURITY_USER"), env.get("ALLURE_SECURITY_PASS")
    if not user or not password:
        log("allure: ALLURE_SECURITY_USER/_PASS unavailable (GitLab variable or Infisical): not published")
        return 2
    files = collect_results(paths or ["ci-out/junit"])
    if not files:
        log("allure: no test results found: nothing to publish")
        return 2
    base = env.get("ALLURE_URL", "http://allure.allure.svc.cluster.local/allure-docker-service").rstrip("/")
    project = env.get("ALLURE_PROJECT_ID", "aegispulse")
    q = urllib.parse.quote
    json_h = {"Content-Type": "application/json"}
    _check(
        call("POST", f"{base}/login", json_h, json.dumps({"username": user, "password": password}).encode()),
        "allure login",
    )
    csrf = {"X-CSRF-TOKEN": ""}  # filled from the csrf_access_token cookie by the transport
    # one execution per pipeline: start from an empty results directory
    cleaned = call("GET", f"{base}/clean-results?project_id={q(project)}", csrf, None)
    if cleaned.status != 404:  # 404: the project does not exist yet; send-results creates it (force_project_creation)
        _check(cleaned, "allure clean-results")
    batches = result_batches(files)
    batches[-1].append(
        {
            "file_name": "executor.json",
            "content_base64": base64.b64encode(json.dumps(executor_json(env)).encode()).decode(),
        }
    )
    for i, batch in enumerate(batches, 1):
        _check(
            call(
                "POST",
                f"{base}/send-results?project_id={q(project)}&force_project_creation=true",
                {**json_h, **csrf},
                json.dumps({"results": batch}).encode(),
            ),
            f"allure send-results (batch {i}/{len(batches)})",
        )
    name = f"{env.get('CI_COMMIT_REF_NAME', 'local')} {env.get('CI_COMMIT_SHORT_SHA', '')}".strip()
    gen = _check(
        call(
            "GET",
            f"{base}/generate-report?project_id={q(project)}&execution_name={q(name)}"
            f"&execution_from={q(env.get('CI_PIPELINE_URL', ''))}&execution_type=gitlab",
            csrf,
            None,
        ),
        "allure generate-report",
    )
    url = ""
    with contextlib.suppress(ValueError):
        url = json.loads(gen.body).get("data", {}).get("report_url", "")
    public = env.get("ALLURE_PUBLIC_URL", "https://allure.rmwhs.com/allure-docker-service-ui")
    log(f"allure: {len(files)} result file(s) published to project {project}; report: {public}/projects/{project}")
    if url:
        log(f"allure: generated {url.rsplit('/projects/', 1)[-1]}")
    return 0


# --- DefectDojo ---------------------------------------------------------------------------------------------------
@dataclass(frozen=True)
class Report:
    path: Path
    scan_type: str
    title: str


def find_reports(root: Path = Path(".")) -> list[Report]:
    out: list[Report] = []
    fixed = [
        ("ci-out/scan/gitleaks.json", "Gitleaks Scan", "Gitleaks"),
        ("ci-out/sast/semgrep.json", "GitLab SAST Report", "SAST (Semgrep)"),
        ("ci-out/sast/kics.json", "GitLab SAST Report", "IaC SAST (KICS)"),
        ("gl-secret-detection-report.json", "GitLab Secret Detection Report", "Secret Detection"),
        ("ci-out/scan/deps.trivy.json", "Trivy Scan", "Dependencies (Trivy, lockfiles)"),
    ]
    for rel, scan_type, title in fixed:
        if (root / rel).is_file():
            out.append(Report(root / rel, scan_type, title))
    for f in sorted((root / "ci-out/scan").glob("*.trivy.json")):
        if f.name != "deps.trivy.json":
            out.append(Report(f, "Trivy Scan", f"Image {f.name.removesuffix('.trivy.json')} (Trivy)"))
    zap = root / "ci-out/zap"
    for f in sorted(zap.glob("*.xml")) if zap.is_dir() else []:  # DefectDojo's ZAP parser reads the XML report
        out.append(Report(f, "ZAP Scan", f"DAST {f.stem} (ZAP)"))
    return out


def sanitize(report: Report) -> bytes:
    """Secret Detection: drop source extracts and anything echoing the matched value before it leaves CI."""
    raw = report.path.read_bytes()
    if report.scan_type != "GitLab Secret Detection Report":
        return raw
    data = json.loads(raw)
    for v in data.get("vulnerabilities") or []:
        for key in ("raw_source_code_extract", "cve"):
            v.pop(key, None)
        loc = v.get("location") or {}
        loc.pop("raw_source_code_extract", None)
    return json.dumps(data).encode()


def multipart(fields: Mapping[str, str], file_name: str, content: bytes) -> tuple[str, bytes]:
    boundary = uuid.uuid4().hex
    parts: list[bytes] = []
    for k, v in fields.items():
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
    parts.append(
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{file_name}"\r\n'
        f"Content-Type: application/json\r\n\r\n".encode()
        + content
        + b"\r\n"
    )
    parts.append(f"--{boundary}--\r\n".encode())
    return f"multipart/form-data; boundary={boundary}", b"".join(parts)


def publish_defectdojo(env: Mapping[str, str], root: Path, call: Transport, log: Callable[[str], None]) -> int:
    key = env.get("DEFECTDOJO_API_KEY")
    if not key:
        log("defectdojo: DEFECTDOJO_API_KEY unavailable (GitLab variable or Infisical): not published")
        return 2
    reports = find_reports(root)
    if not reports:
        log("defectdojo: no security reports in this pipeline: nothing to publish")
        return 2
    base = env.get("DEFECTDOJO_URL", "http://defectdojo-django.defectdojo.svc.cluster.local").rstrip("/")
    host = env.get("DEFECTDOJO_HOST", "defectdojo.rmwhs.com")  # Django ALLOWED_HOSTS: the public name only
    branch = env.get("CI_COMMIT_REF_NAME", "local")
    common = {
        "product_type_name": env.get("DEFECTDOJO_PRODUCT_TYPE", "AegisPulse"),
        "product_name": env.get("DEFECTDOJO_PRODUCT", "AegisPulse"),
        "engagement_name": f"CI {branch}",
        "auto_create_context": "true",
        "deduplication_on_engagement": "true",
        "close_old_findings": "true",
        "active": "true",
        "verified": "false",
        "minimum_severity": "Info",
        "branch_tag": branch,
        "commit_hash": env.get("CI_COMMIT_SHA", ""),
        "build_id": env.get("CI_PIPELINE_ID", ""),
        "version": env.get("CI_COMMIT_SHORT_SHA", ""),
        "source_code_management_uri": env.get("CI_PROJECT_URL", ""),
    }
    failed = 0
    for r in reports:
        ctype, body = multipart({**common, "scan_type": r.scan_type, "test_title": r.title}, r.path.name, sanitize(r))
        resp = call(
            "POST",
            f"{base}/api/v2/reimport-scan/",
            {"Authorization": f"Token {key}", "Host": host, "Content-Type": ctype, "Accept": "application/json"},
            body,
        )
        if resp.status >= 300:
            failed += 1
            detail = resp.body[:300].decode("utf-8", "replace").replace("\n", " ")
            log(f"defectdojo: {r.title}: HTTP {resp.status} {detail}")
            continue
        stats = ""
        with contextlib.suppress(ValueError, AttributeError):
            st = (json.loads(resp.body).get("statistics") or {}).get("after") or {}
            stats = f" ({st.get('total', {}).get('active', '?')} active)" if st else ""
        log(f"defectdojo: {r.title} -> test '{r.title}'{stats}")
    where = f"{common['product_name']} / {common['engagement_name']}"
    log(f"defectdojo: {len(reports) - failed}/{len(reports)} report(s) imported into {where}")
    return 1 if failed else 0


NEEDS = {"allure": ["ALLURE_SECURITY_USER", "ALLURE_SECURITY_PASS"], "defectdojo": ["DEFECTDOJO_API_KEY"]}


def infisical_fetch(names: list[str], env: Mapping[str, str]) -> dict[str, str]:
    return infisical_secrets.resolve(names, env)


def main(
    argv: list[str],
    environ: Mapping[str, str] | None = None,
    call: Transport | None = None,
    fetch: Callable[[list[str], Mapping[str, str]], dict[str, str]] | None = infisical_fetch,
) -> int:
    ap = argparse.ArgumentParser(description="Publish CI results to Allure or DefectDojo (ADR-0024).")
    ap.add_argument("target", choices=["allure", "defectdojo"])
    ap.add_argument("paths", nargs="*")
    a = ap.parse_args(argv)
    env: Mapping[str, str] = os.environ if environ is None else environ
    transport = call or urllib_transport()

    def log(m: str) -> None:
        print(m, flush=True)

    if fetch is not None:  # credentials not in the job environment come from Infisical (allowlisted, never printed)
        try:
            env = {**env, **fetch(NEEDS[a.target], env)}
        except infisical_secrets.NotConfiguredError as e:
            log(f"{a.target}: credentials unavailable: {e}")  # the publish step reports exit 2
        except (infisical_secrets.InfisicalError, urllib.error.URLError, TimeoutError, ValueError, KeyError) as e:
            log(f"{a.target}: Infisical: {e}")
            return 1

    try:
        if a.target == "allure":
            return publish_allure(env, a.paths, transport, log)
        return publish_defectdojo(env, Path(a.paths[0]) if a.paths else Path("."), transport, log)
    except (ServiceError, urllib.error.URLError, TimeoutError) as e:
        log(f"{a.target}: {e}")
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
