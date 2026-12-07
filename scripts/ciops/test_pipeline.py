"""Pure parts of the pipeline reader (no network): remote parsing, log cleaning, the job table."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from types import ModuleType

import pytest


def _load() -> ModuleType:
    spec = importlib.util.spec_from_file_location("ciops_pipeline", Path(__file__).with_name("pipeline.py"))
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


pipeline = _load()


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        ("https://gitlab.example.test/apps/aegispulse.git", ("gitlab.example.test", "apps/aegispulse")),
        ("https://user@gitlab.example.test/apps/aegispulse", ("gitlab.example.test", "apps/aegispulse")),
        ("git@gitlab.example.test:apps/aegispulse.git\n", ("gitlab.example.test", "apps/aegispulse")),
        ("ssh://git@gitlab.example.test:2222/apps/aegispulse.git", ("gitlab.example.test", "apps/aegispulse")),
    ],
)
def test_parse_remote_reads_host_and_project(url: str, expected: tuple[str, str]) -> None:
    assert pipeline.parse_remote(url) == expected


def test_parse_remote_rejects_something_else() -> None:
    with pytest.raises(pipeline.UsageError):
        pipeline.parse_remote("not a remote")


def test_clean_log_drops_colour_timestamps_sections_and_blank_lines() -> None:
    raw = (
        "2026-12-07T11:30:07.503742Z 01O \x1b[31mFAIL\x1b[39m e2e/files.e2e.test.ts\n"
        "2026-12-07T11:30:07.503770Z 00O+section_start:1796667472:restore_cache\r\x1b[0K\n"
        "\n"
        "2026-12-07T11:30:08.000000Z 01E ERROR: Job failed\n"
    )
    assert pipeline.clean_log(raw) == ["FAIL e2e/files.e2e.test.ts", "ERROR: Job failed"]


def test_job_table_collapses_the_build_matrix() -> None:
    jobs = [
        {"id": 3, "name": "verify:dev:smoke", "status": "failed", "duration": 929.4},
        {"id": 1, "name": "build:images: [files]", "status": "success", "duration": 90},
        {"id": 2, "name": "build:images: [events]", "status": "success", "duration": 95},
    ]
    table = pipeline.job_table(jobs)
    assert table[0].split() == ["3", "verify:dev:smoke", "failed", "929s"]
    assert "2 success" in table[1]
    assert "build:images" in table[1]


def test_reads_are_retried_after_a_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[int] = []

    class Response:
        def __enter__(self) -> Response:
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def read(self) -> bytes:
            return b'{"ok": true}'

    def fake_urlopen(_request: object, timeout: float) -> Response:
        calls.append(1)
        if len(calls) < 3:
            raise TimeoutError("The read operation timed out")
        return Response()

    monkeypatch.setattr(pipeline.urllib.request, "urlopen", fake_urlopen)
    monkeypatch.setattr(pipeline, "RETRY_WAIT_S", 0.0)
    gl = pipeline.GitLab.__new__(pipeline.GitLab)
    gl.base = "https://gitlab.example.test/api/v4/projects/1"
    gl._token = "t"  # noqa: S105 - a placeholder, not a credential
    assert gl.get("pipelines/1") == {"ok": True}
    assert len(calls) == 3


def test_a_write_is_never_retried(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[int] = []

    def fake_urlopen(_request: object, timeout: float) -> object:
        calls.append(1)
        raise TimeoutError("The read operation timed out")

    monkeypatch.setattr(pipeline.urllib.request, "urlopen", fake_urlopen)
    gl = pipeline.GitLab.__new__(pipeline.GitLab)
    gl.base = "https://gitlab.example.test/api/v4/projects/1"
    gl._token = "t"  # noqa: S105 - a placeholder, not a credential
    with pytest.raises(TimeoutError):
        gl.post("jobs/1/retry")
    assert len(calls) == 1
