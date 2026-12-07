"""Worst-case namespace usage vs the bootstrap ResourceQuota (PROJECT.md §5.3, NFR-03; architecture review 9a).

Admission counts every pod that exists at once, so the worst case is: every Deployment/StatefulSet replica, plus every
CronJob running together, plus the largest pre-rollout Job, plus one rollout surge pod (the largest Deployment pod).
Only one pre-rollout Job exists at a time: ci/deploy.sh (run_job) deletes the previous one, applies the next and waits
for it to complete, and completed pods do not count against a quota (2026-12-06; summing them overstated the worst
case by every Job but one). The
per-tier *request budgets* (ci/lib/resource_budget.py) stay the scheduling rule; this check only proves the quota
can never reject a planned pod. Usage: quota_check.py OVERLAY_RENDER BOOTSTRAP_RENDER
"""

import sys
from pathlib import Path
from typing import Any

import yaml


def cpu_m(v: str) -> float:
    return float(v[:-1]) if v.endswith("m") else float(v) * 1000


def mem_mi(v: str) -> float:
    units = {"Ki": 1 / 1024, "Mi": 1, "Gi": 1024, "Ti": 1024 * 1024}
    for suffix, factor in units.items():
        if v.endswith(suffix):
            return float(v[: -len(suffix)]) * factor
    return float(v) / (1024 * 1024)


def pod_totals(pod: dict[str, Any]) -> tuple[float, float, float]:
    rc = rm = lm = 0.0
    for c in pod.get("containers", []):
        res = c.get("resources") or {}
        rc += cpu_m(str(res["requests"]["cpu"]))
        rm += mem_mi(str(res["requests"]["memory"]))
        lm += mem_mi(str(res["limits"]["memory"]))
    return rc, rm, lm


def main(render_path: str, bootstrap_path: str) -> int:
    worst = [0.0, 0.0, 0.0]
    surge = [0.0, 0.0, 0.0]
    job = [0.0, 0.0, 0.0]
    for doc in yaml.safe_load_all(Path(render_path).read_text()):
        if not doc or doc["kind"] not in ("Deployment", "StatefulSet", "Job", "CronJob"):
            continue
        spec = doc["spec"]
        tpl = spec.get("template") or spec["jobTemplate"]["spec"]["template"]
        totals = pod_totals(tpl["spec"])
        replicas = int(spec.get("replicas", 1))
        for i in range(3):
            if doc["kind"] == "Job":  # serialised by ci/deploy.sh: only the largest counts
                job[i] = max(job[i], totals[i])
                continue
            worst[i] += totals[i] * replicas
            if doc["kind"] == "Deployment":
                surge[i] = max(surge[i], totals[i])
    worst = [w + s + j for w, s, j in zip(worst, surge, job, strict=True)]
    hard: dict[str, str] = {}
    for doc in yaml.safe_load_all(Path(bootstrap_path).read_text()):
        if doc and doc["kind"] == "ResourceQuota":
            hard = doc["spec"]["hard"]
    limits = (cpu_m(hard["requests.cpu"]), mem_mi(hard["requests.memory"]), mem_mi(hard["limits.memory"]))
    names = ("requests.cpu (m)", "requests.memory (Mi)", "limits.memory (Mi)")
    bad = False
    for name, used, cap in zip(names, worst, limits, strict=True):
        ok = used <= cap
        bad |= not ok
        print(f"  {name:22s} worst case {used:8.0f} / quota {cap:8.0f}  {'OK' if ok else 'OVER'}")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2]))
