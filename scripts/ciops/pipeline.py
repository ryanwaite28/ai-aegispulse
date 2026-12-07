"""Read GitLab pipelines from the workstation: wait for one, list its jobs, print a job's log or an artifact file.

Workstation tooling only (.claude/skills/ci-triage); the platform and the pipeline never run it. Standard library only.
Read-only against GitLab, with one exception that needs an explicit flag (`retry`, for a failed job).

Usage:
  pipeline.py watch [REV]                wait for REV's pipeline (default HEAD) to finish; print the job table
  pipeline.py wait-jobs [REV] PREFIX     wait until every job whose name starts with PREFIX has finished
  pipeline.py jobs [REV|#ID]             job table of a pipeline (a revision, or #<pipeline id>)
  pipeline.py log JOB_ID [-g REGEX] [-n N]   job log without colour codes and timestamps; -g filters, -n caps lines
  pipeline.py artifact JOB_ID PATH       print one artifact file of a job (text)
  pipeline.py running                    exit 0 and print the pipeline if one is running on the branch, else exit 1
  pipeline.py retry JOB_ID --yes         retry one failed job (the only write; refused for jobs that did not fail)

The token is read from the file named by GITLAB_TOKEN_FILE, or from GITLAB_TOKEN. It is never printed.
The GitLab host and project come from the `origin` remote; GITLAB_PROJECT (the numeric project id) overrides the
project, which is needed where the proxy in front of GitLab rejects the URL-encoded path.

Exit codes: 0 ok (watch: pipeline succeeded) · 1 pipeline or lookup failed · 2 usage or configuration error.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

USER_AGENT = "aegispulse-ops/1.0"  # the edge blocks the default urllib agent
FINAL = {"success", "failed", "canceled", "skipped", "manual"}
RETRIES = 6
RETRY_WAIT_S = 10.0
ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
STAMP = re.compile(r"^\d{4}-\d\d-\d\dT[\d:.]+Z \d\d[OE][+ ]?")
SECTION = re.compile(r"^section_(start|end):\d+:[\w.-]+\r?")


class UsageError(Exception):
    pass


def parse_remote(url: str) -> tuple[str, str]:
    """(host, project path) of a git remote URL, https or ssh form."""
    m = re.match(r"^(?:https?://(?:[^@/]+@)?|git@|ssh://git@)([^/:]+)(?::\d+)?[/:](.+?)(?:\.git)?/?$", url.strip())
    if m is None:
        raise UsageError(f"cannot read host and project from remote {url!r}")
    return m.group(1), m.group(2)


def clean_log(text: str) -> list[str]:
    """Log lines without colour codes, runner timestamps and section markers."""
    lines = []
    for raw in text.splitlines():
        line = SECTION.sub("", STAMP.sub("", ANSI.sub("", raw))).rstrip()
        if line:
            lines.append(line)
    return lines


def job_table(jobs: list[dict[str, Any]]) -> list[str]:
    """One line per job, matrix build jobs collapsed to a count per status."""
    rows = []
    builds: dict[str, int] = {}
    for job in sorted(jobs, key=lambda j: str(j["name"])):
        name = str(job["name"])
        if name.startswith("build:images"):
            builds[str(job["status"])] = builds.get(str(job["status"]), 0) + 1
            continue
        rows.append(f"{job['id']:>6}  {name:<28} {job['status']:<20} {int(job.get('duration') or 0)}s")
    if builds:
        rows.append("        build:images                 " + ", ".join(f"{n} {s}" for s, n in sorted(builds.items())))
    return rows


class GitLab:
    def __init__(self, repo: Path) -> None:
        remote = subprocess.run(
            ["git", "-C", str(repo), "remote", "get-url", "origin"],
            check=True,
            capture_output=True,
            text=True,
        ).stdout
        host, project = parse_remote(remote)
        # GITLAB_PROJECT (numeric id) wins: an ingress in front of GitLab may reject the encoded path form.
        project = os.environ.get("GITLAB_PROJECT", "").strip() or project
        self.base = f"https://{host}/api/v4/projects/{urllib.parse.quote(project, safe='')}"
        self.repo = repo
        token_file = os.environ.get("GITLAB_TOKEN_FILE", "")
        token = Path(token_file).read_text().strip() if token_file else os.environ.get("GITLAB_TOKEN", "").strip()
        if not token:
            raise UsageError("set GITLAB_TOKEN_FILE (a file holding the token) or GITLAB_TOKEN")
        self._token = token

    def _open(self, path: str, method: str = "GET") -> bytes:
        """One request. Reads are retried on a timeout or a dropped connection (a watcher runs for an hour)."""
        request = urllib.request.Request(
            f"{self.base}/{path}",
            method=method,
            headers={"PRIVATE-TOKEN": self._token, "User-Agent": USER_AGENT},
        )
        attempts = RETRIES if method == "GET" else 1
        for attempt in range(1, attempts + 1):
            try:
                with urllib.request.urlopen(request, timeout=60) as response:
                    body: bytes = response.read()
                    return body
            except urllib.error.HTTPError as error:
                if error.code < 500 or attempt == attempts:
                    raise
            except (TimeoutError, urllib.error.URLError, ConnectionError):
                if attempt == attempts:
                    raise
            time.sleep(RETRY_WAIT_S * attempt)
        raise AssertionError("unreachable")

    def get(self, path: str) -> Any:
        return json.loads(self._open(path))

    def text(self, path: str) -> str:
        return self._open(path).decode("utf-8", errors="replace")

    def post(self, path: str) -> Any:
        return json.loads(self._open(path, method="POST"))

    def branch(self) -> str:
        return subprocess.run(
            ["git", "-C", str(self.repo), "rev-parse", "--abbrev-ref", "HEAD"],
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()

    def sha(self, rev: str) -> str:
        return subprocess.run(
            ["git", "-C", str(self.repo), "rev-parse", rev],
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()

    def pipeline_id(self, ref: str, wait_s: int = 0) -> int:
        """Pipeline of a revision, or of `#<id>`. Waits up to wait_s for it to appear."""
        if ref.startswith("#"):
            return int(ref[1:])
        sha = self.sha(ref)
        deadline = time.monotonic() + wait_s
        while True:
            found = self.get(f"pipelines?sha={sha}&per_page=1")
            if found:
                return int(found[0]["id"])
            if time.monotonic() >= deadline:
                raise UsageError(f"no pipeline for {sha[:8]}")
            time.sleep(15)

    def jobs(self, pipeline: int) -> list[dict[str, Any]]:
        jobs: list[dict[str, Any]] = self.get(f"pipelines/{pipeline}/jobs?per_page=100")
        return jobs


def cmd_watch(gl: GitLab, rev: str) -> int:
    pipeline = gl.pipeline_id(rev, wait_s=600)
    status = ""
    while status not in {"success", "failed", "canceled", "skipped"}:
        if status:
            time.sleep(30)
        status = str(gl.get(f"pipelines/{pipeline}")["status"])
    print(f"pipeline {pipeline}: {status}")
    print("\n".join(job_table(gl.jobs(pipeline))))
    return 0 if status == "success" else 1


def cmd_wait_jobs(gl: GitLab, rev: str, prefix: str) -> int:
    pipeline = gl.pipeline_id(rev, wait_s=600)
    while True:
        jobs = [j for j in gl.jobs(pipeline) if str(j["name"]).startswith(prefix)]
        if jobs and all(j["status"] in FINAL for j in jobs):
            break
        if str(gl.get(f"pipelines/{pipeline}")["status"]) in {"success", "failed", "canceled", "skipped"}:
            break
        time.sleep(30)
    print(f"pipeline {pipeline}")
    print("\n".join(job_table(jobs)) if jobs else f"no job named {prefix}*")
    return 0 if jobs and all(j["status"] == "success" for j in jobs) else 1


def cmd_log(gl: GitLab, job: int, pattern: str | None, limit: int) -> int:
    lines = clean_log(gl.text(f"jobs/{job}/trace"))
    if pattern is not None:
        regex = re.compile(pattern)
        lines = [line for line in lines if regex.search(line)]
    print("\n".join(line[:400] for line in lines[-limit:] if limit > 0))
    return 0


def cmd_running(gl: GitLab) -> int:
    branch = urllib.parse.quote(gl.branch(), safe="")
    for status in ("running", "pending", "created", "waiting_for_resource", "preparing"):
        found = gl.get(f"pipelines?ref={branch}&status={status}&per_page=1")
        if found:
            print(f"pipeline {found[0]['id']} is {status} ({str(found[0]['sha'])[:8]})")
            return 0
    return 1


def cmd_retry(gl: GitLab, job: int, confirmed: bool) -> int:
    if not confirmed:
        raise UsageError("retry changes the pipeline; pass --yes")
    status = str(gl.get(f"jobs/{job}")["status"])
    if status != "failed":
        raise UsageError(f"job {job} is {status}; only a failed job may be retried")
    new = gl.post(f"jobs/{job}/retry")
    print(f"retried as job {new['id']} ({new['status']})")
    return 0


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="pipeline.py", description=(__doc__ or "").split("\n\n")[0])
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("watch").add_argument("rev", nargs="?", default="HEAD")
    wait = sub.add_parser("wait-jobs")
    wait.add_argument("rev_or_prefix")
    wait.add_argument("prefix", nargs="?")
    sub.add_parser("jobs").add_argument("ref", nargs="?", default="HEAD")
    log = sub.add_parser("log")
    log.add_argument("job", type=int)
    log.add_argument("-g", "--grep")
    log.add_argument("-n", "--lines", type=int, default=200)
    artifact = sub.add_parser("artifact")
    artifact.add_argument("job", type=int)
    artifact.add_argument("path")
    sub.add_parser("running")
    retry = sub.add_parser("retry")
    retry.add_argument("job", type=int)
    retry.add_argument("--yes", action="store_true")
    args = parser.parse_args(argv)
    try:
        gl = GitLab(Path(__file__).resolve().parents[2])
        if args.command == "watch":
            return cmd_watch(gl, args.rev)
        if args.command == "wait-jobs":
            rev, prefix = (args.rev_or_prefix, args.prefix) if args.prefix else ("HEAD", args.rev_or_prefix)
            return cmd_wait_jobs(gl, rev, prefix)
        if args.command == "jobs":
            pipeline = gl.pipeline_id(args.ref)
            print(f"pipeline {pipeline}: {gl.get(f'pipelines/{pipeline}')['status']}")
            print("\n".join(job_table(gl.jobs(pipeline))))
            return 0
        if args.command == "log":
            return cmd_log(gl, args.job, args.grep, args.lines)
        if args.command == "artifact":
            print(gl.text(f"jobs/{args.job}/artifacts/{urllib.parse.quote(args.path)}"))
            return 0
        if args.command == "running":
            return cmd_running(gl)
        return cmd_retry(gl, args.job, args.yes)
    except UsageError as error:
        print(f"pipeline.py: {error}", file=sys.stderr)
        return 2
    except urllib.error.HTTPError as error:
        print(f"pipeline.py: GitLab answered {error.code} for {error.url}", file=sys.stderr)
        return 1
    except (TimeoutError, urllib.error.URLError, ConnectionError) as error:
        print(f"pipeline.py: GitLab did not answer after {RETRIES} attempts ({error})", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
