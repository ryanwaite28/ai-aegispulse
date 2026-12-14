"""FR-EVAL-02: posting a report to recordEvalRun through the gateway. One body per component; 201 recorded, 200 already
recorded; degraded and unattributed runs are never posted; any other answer fails."""

import json
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any, ClassVar

import pytest

from eval.runner import post

SHA = "dd4f10b0c1d2"
REPORT: dict[str, Any] = {
    "gitSha": SHA,
    "datasetVersion": "golden-v2+b8f349304044",
    "runKey": f"{SHA}:golden-v2+b8f349304044",
    "degraded": None,
    "passed": True,
    "components": [
        {"component": "SCANNER", "componentVersion": "v1", "metrics": {"sensitivity_macro_f1": 1.0}, "passed": True,
         "failures": []},
        {"component": "SCORING", "componentVersion": "v2", "metrics": {"auc_heuristic": 0.99}, "passed": True,
         "failures": []},
    ],
}  # fmt: skip


class _Gateway(BaseHTTPRequestHandler):
    seen: ClassVar[list[tuple[str, str | None, dict[str, Any]]]] = []
    recorded: ClassVar[set[str]] = set()
    answer: ClassVar[int | None] = None

    def do_POST(self) -> None:
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        _Gateway.seen.append((self.path, self.headers.get("authorization"), body))
        key = f"{body['runKey']}|{body['component']}"
        status = _Gateway.answer or (200 if key in _Gateway.recorded else 201)
        _Gateway.recorded.add(key)
        self.send_response(status)
        if status in (301, 302, 307):
            self.send_header("location", "/v1/intel/eval-runs")
        self.send_header("content-type", "application/json")
        self.end_headers()
        echo = {"runKey": body["runKey"], "component": body["component"]}
        self.wfile.write(json.dumps({"data": echo if status < 300 else {}, "meta": {}}).encode())

    def log_message(self, *_: object) -> None:
        pass


@pytest.fixture
def gateway(monkeypatch: pytest.MonkeyPatch) -> Iterator[str]:
    monkeypatch.setattr(_Gateway, "seen", [])
    monkeypatch.setattr(_Gateway, "recorded", set())
    monkeypatch.setattr(_Gateway, "answer", None)
    server = HTTPServer(("127.0.0.1", 0), _Gateway)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{server.server_port}"
    server.shutdown()
    server.server_close()


def test_fr_eval_02_each_component_is_posted_once_and_a_repost_is_already_recorded(gateway: str) -> None:
    assert post.post_report(REPORT, gateway, "tok") == [("SCANNER", 201), ("SCORING", 201)]
    assert post.post_report(REPORT, gateway, "tok") == [("SCANNER", 200), ("SCORING", 200)]
    path, auth, body = _Gateway.seen[0]
    assert (path, auth) == ("/v1/intel/eval-runs", "Bearer tok")
    assert body == {"runKey": REPORT["runKey"], "gitSha": SHA, "datasetVersion": REPORT["datasetVersion"],
                    "component": "SCANNER", "componentVersion": "v1", "metrics": {"sensitivity_macro_f1": 1.0},
                    "passed": True}  # fmt: skip


def test_fr_eval_02_degraded_and_unattributed_runs_are_never_posted() -> None:
    degraded = {**REPORT, "degraded": "SCANNER"}
    with pytest.raises(post.PostError):
        post.records(degraded)
    placeholder = {**REPORT, "gitSha": "0000000"}
    with pytest.raises(post.PostError):
        post.records(placeholder)


def test_fr_eval_02_a_refusal_fails_the_post(gateway: str, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(_Gateway, "answer", 403)
    with pytest.raises(post.PostError, match="403"):
        post.post_report(REPORT, gateway, "tok")


def test_fr_eval_02_the_cli_reads_the_token_from_a_file(gateway: str, tmp_path: Path) -> None:
    report, token = tmp_path / "r.json", tmp_path / "token"
    report.write_text(json.dumps(REPORT))
    token.write_text("secret-token\n")
    assert post.main(["post", str(report), "--url", gateway, "--token-file", str(token)]) == 0
    assert {auth for _, auth, _ in _Gateway.seen} == {"Bearer secret-token"}
    token.write_text("")
    assert post.main(["post", str(report), "--url", gateway, "--token-file", str(token)]) == 1


def test_fr_eval_02_the_token_never_goes_over_plain_http_to_a_remote_host() -> None:
    for url in ("http://aegispulse-api.example.com", "ftp://127.0.0.1", "file:///etc/passwd"):
        with pytest.raises(post.PostError, match="https"):
            post.endpoint(url)
    assert post.endpoint("https://aegispulse-api.example.com/").endswith("/v1/intel/eval-runs")
    assert post.endpoint("http://127.0.0.1:18090").startswith("http://127.0.0.1:18090/")


def test_fr_eval_02_a_redirect_is_refused_not_followed(gateway: str, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(_Gateway, "answer", 301)
    with pytest.raises(post.PostError, match="301"):
        post.post_report(REPORT, gateway, "tok")
    assert len(_Gateway.seen) == 1  # the redirect target was never asked
