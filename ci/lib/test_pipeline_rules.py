"""Pipeline-rule guardrail (PROJECT.md §9.8, ADR-0020): the expression reader, and the policy against the real file."""

from __future__ import annotations

import copy
import importlib.util
import sys
from pathlib import Path
from typing import Any

import pytest

_spec = importlib.util.spec_from_file_location("pipeline_rules", Path(__file__).with_name("pipeline_rules.py"))
assert _spec is not None
assert _spec.loader is not None
pr = importlib.util.module_from_spec(_spec)
sys.modules["pipeline_rules"] = pr
_spec.loader.exec_module(pr)

ROOT = Path(__file__).resolve().parents[2]
MAIN = {"CI_COMMIT_BRANCH": "main", "CI_PIPELINE_SOURCE": "push"}
FEATURE_ONLY = '$CI_COMMIT_BRANCH == "feature/project" || $CI_COMMIT_BRANCH =~ /^hotfix\\//'


@pytest.fixture(scope="module")
def real() -> dict[str, Any]:
    doc: dict[str, Any] = pr.load((ROOT / ".gitlab-ci.yml").read_text())
    return doc


@pytest.mark.parametrize(
    ("expression", "variables", "expected"),
    [
        ('$CI_COMMIT_BRANCH == "main"', MAIN, True),
        ('$CI_COMMIT_BRANCH != "main"', MAIN, False),
        ("$CI_COMMIT_TAG", MAIN, False),
        ("$CI_COMMIT_TAG", {"CI_COMMIT_TAG": "v1.0.0"}, True),
        ("$CI_COMMIT_TAG == null", MAIN, True),
        ("$CI_COMMIT_TAG =~ /^v\\d+\\.\\d+\\.\\d+$/", {"CI_COMMIT_TAG": "v1.2.3"}, True),
        ("$CI_COMMIT_TAG =~ /^v\\d+\\.\\d+\\.\\d+$/", {"CI_COMMIT_TAG": "v1.2"}, False),
        ("$CI_COMMIT_TAG =~ /^v/", MAIN, False),  # an undefined variable never matches
        ("$CI_COMMIT_BRANCH =~ /^hotfix\\//", {"CI_COMMIT_BRANCH": "hotfix/7"}, True),
        ("$CI_COMMIT_BRANCH !~ /^hotfix\\//", MAIN, True),
        (FEATURE_ONLY, MAIN, False),
        (FEATURE_ONLY, {"CI_COMMIT_BRANCH": "feature/project"}, True),
        ('$A == "1" || $B == "1" && $C == "1"', {"A": "1"}, True),  # && binds tighter than ||
        ('($A == "1" || $B == "1") && $C == "1"', {"A": "1"}, False),
        ("$CI_COMMIT_BRANCH && $CI_OPEN_MERGE_REQUESTS", MAIN, False),
        ("$FULL_PIPELINE == '1'", {"FULL_PIPELINE": "1"}, True),
    ],
)
def test_rule_expressions_read_as_gitlab_reads_them(expression: str, variables: dict[str, str], expected: bool) -> None:
    assert pr.evaluate(expression, variables) is expected


@pytest.mark.parametrize("expression", ["$A ==", '$A == "x" extra', "($A", "$A =~ $B", "/x/", "$A === 1"])
def test_an_unreadable_rule_is_an_error_not_a_pass(expression: str) -> None:
    with pytest.raises(pr.RulesError):
        pr.evaluate(expression, {"A": "x", "B": "x"})


def test_reference_tags_are_resolved_and_flattened_into_rules() -> None:
    doc = pr.load(
        """
.full:
  rules:
    - if: $CI_COMMIT_BRANCH == "main"
job:
  script: [x]
  rules:
    - !reference [.full, rules]
    - changes: [a]
"""
    )
    assert doc["job"]["rules"] == [{"if": '$CI_COMMIT_BRANCH == "main"'}, {"changes": ["a"]}]
    assert pr.rules_when(doc["job"], MAIN, changes_match=False) == "on_success"
    assert pr.rules_when(doc["job"], {"CI_COMMIT_BRANCH": "x"}, changes_match=False) is None
    assert pr.rules_when(doc["job"], {"CI_COMMIT_BRANCH": "x"}, changes_match=True) == "on_success"


def test_first_matching_rule_decides_and_never_excludes() -> None:
    job = {"rules": [{"if": '$CI_COMMIT_BRANCH == "main"', "when": "never"}, {"when": "manual"}]}
    assert pr.rules_when(job, MAIN, changes_match=True) is None
    assert pr.rules_when(job, {"CI_COMMIT_BRANCH": "x"}, changes_match=True) == "manual"


@pytest.mark.parametrize(
    ("pattern", "path", "expected"),
    [
        ("tests/**/*", "tests/chaos/support.ts", True),
        ("tests/**/*", "tests/package.json", True),  # **/ is also no directory at all
        ("tests/**/*", "scripts/tests/x", False),
        ("**/*.py", "conftest.py", True),
        ("**/*.{ts,py}", "a/b/c.py", True),
        ("**/*.{ts,py}", "a/b/c.java", False),
        ("ci/*.sh", "ci/lib/x.sh", False),  # one * stays within a directory
        (".nvmrc", "xnvmrc", False),
    ],
)
def test_path_patterns_match_as_gitlab_matches_them(pattern: str, path: str, expected: bool) -> None:
    assert pr.path_matches(pattern, path) is expected


def test_a_push_that_matches_only_some_path_lists_is_checked(real: dict[str, Any]) -> None:
    """Pipeline 238: only tests/ files changed, so the suite ran without the plan:images job it needs."""
    doc = copy.deepcopy(real)
    plan = doc["plan:images"]
    plan["rules"] = [r for r in plan["rules"] if "tests/**/*" not in r.get("changes", [])]
    problems = pr.check(doc)
    assert any("only tests/dir/file changed" in p and "test:integration:node needs plan:images" in p for p in problems)


def test_the_real_pipeline_file_has_no_violation(real: dict[str, Any]) -> None:
    assert pr.check(real) == []


def test_the_release_line_contains_the_prod_jobs_and_no_build(real: dict[str, Any]) -> None:
    for kind in ("main push", "tag"):
        included = pr.pipeline(real, pr.SCENARIOS[kind], changes_match=True)
        assert included is not None
        assert {"deploy:prod", "verify:prod:smoke", "verify:prod:zap", "plan:images"} <= set(included)
        assert not [name for name in included if name.startswith(("build:", "deploy:dev", "sign:", "record:dev"))]
    on_main = pr.pipeline(real, pr.SCENARIOS["main push"], changes_match=True)
    assert on_main is not None
    assert on_main["deploy:prod"] == "manual"


def _mutated(real: dict[str, Any], job: str, **fields: Any) -> dict[str, Any]:
    doc = copy.deepcopy(real)
    doc[job] = {**doc[job], **fields}
    return doc


@pytest.mark.parametrize(
    ("job", "fields", "expected"),
    [
        ("build:images", {"rules": [{"if": "$CI_COMMIT_BRANCH"}]}, "builds an image on the release line"),
        ("deploy:dev", {"rules": [{"if": "$CI_COMMIT_BRANCH"}]}, "deploy:dev touches dev outside"),
        ("sign:images", {"rules": [{"if": '$CI_COMMIT_BRANCH == "main"'}]}, "sign:images touches dev outside"),
        ("record:dev:release", {"rules": [{"if": '$CI_COMMIT_BRANCH == "main"'}]}, "record:dev:release touches dev"),
        ("deploy:prod", {"rules": [{"if": FEATURE_ONLY}]}, "deploy:prod touches prod outside main"),
        ("deploy:prod", {"rules": [{"if": '$CI_COMMIT_BRANCH == "main"'}]}, "deploy:prod must be manual on main"),
        ("deploy:prod", {"rules": [{"if": "$CI_COMMIT_TAG"}]}, "main push (every path rule matching): deploy:prod is"),
        ("verify:prod:smoke", {"environment": None}, "must declare the prod environment"),
        ("verify:dev:smoke", {"environment": {"name": "prod"}}, "the prod environment belongs to the prod stages"),
        ("plan:images", {"rules": [{"if": FEATURE_ONLY}]}, "test:integration:node needs plan:images"),
        ("drill:dev:rollback", {"rules": [{"if": FEATURE_ONLY, "when": "manual"}]}, "needs deploy:dev, which is not"),
        ("test:node", {"environment": "dev"}, "merge request (every path rule matching): test:node"),
    ],
)
def test_each_way_of_breaking_the_policy_is_reported(
    real: dict[str, Any], job: str, fields: dict[str, Any], expected: str
) -> None:
    problems = pr.check(_mutated(real, job, **fields))
    assert any(expected in problem for problem in problems), problems


def test_a_workflow_that_drops_tags_is_reported(real: dict[str, Any]) -> None:
    doc = copy.deepcopy(real)
    doc["workflow"] = {"rules": [{"if": "$CI_COMMIT_BRANCH"}, {"if": '$CI_PIPELINE_SOURCE == "merge_request_event"'}]}
    assert any("tag" in problem and "create no pipeline" in problem for problem in pr.check(doc))


def test_cli_exit_codes(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    assert pr.main([]) == 0
    assert "no violation" in capsys.readouterr().out
    bad = tmp_path / "ci.yml"
    bad.write_text("deploy:dev:\n  script: [x]\n  environment: dev\n")
    assert pr.main([str(bad)]) == 1
    assert "PIPELINE RULE VIOLATION" in capsys.readouterr().err
