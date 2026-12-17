"""Guardrail for the pipeline's own rules (PROJECT.md §9.8, ADR-0020): which jobs each kind of pipeline may contain.

It reads .gitlab-ci.yml, evaluates the `workflow` and job `rules` the way GitLab does for a set of pipeline kinds (a
push to `main`, a `v*` tag, `feature/project`, `hotfix/*`, a merge request, any other branch), and fails when:
  - a kind of pipeline cannot be created, or a job needs a job that is not in the same pipeline (GitLab then refuses
    the whole pipeline: this is how a release to `main` would fail at the merge);
  - a job that touches dev (environment `dev`, image signing) runs outside `feature/project` and `hotfix/*`;
  - a job that touches prod (environment `prod`) runs outside `main` and `v*` tags, or `deploy:prod` on `main` is not
    manual, or a job of the prod stages does not declare the prod environment;
  - an image build runs on `main` or a tag (prod receives the digests dev verified, never a rebuild);
  - a merge request or another branch gets a job with an environment.

    python ci/lib/pipeline_rules.py [.gitlab-ci.yml]        exit 0 ok, 1 violations

`changes:` rules depend on the push, so every kind is evaluated with every path rule matching, with none, and once per
path pattern in the file as a push that touches only a file of that pattern. The last one finds a job whose path list is
wider than that of a job it needs (pipeline 238: a push of only `tests/` files). A push of several files includes the
jobs of each, so checking them one at a time covers it.
Jobs that come only from GitLab's included templates are not seen (their names never match the classes above).
"""

from __future__ import annotations

import re
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parents[2]
RESERVED = {"stages", "workflow", "default", "variables", "include", "image", "services", "cache", "spec"}
PROD_STAGES = {"deploy-prod", "verify-prod"}

FEATURE = "feature/project"
FEATURE_PUSH = "feature push"
HOTFIX_PUSH = "hotfix push"
DEPLOY_PROD = "deploy:prod"
PROD = "prod"
SCENARIOS: dict[str, dict[str, str]] = {
    "main push": {"CI_COMMIT_BRANCH": "main", "CI_PIPELINE_SOURCE": "push"},
    "main schedule": {"CI_COMMIT_BRANCH": "main", "CI_PIPELINE_SOURCE": "schedule"},
    "main web": {"CI_COMMIT_BRANCH": "main", "CI_PIPELINE_SOURCE": "web"},
    "tag": {"CI_COMMIT_TAG": "v1.2.3", "CI_PIPELINE_SOURCE": "push"},
    FEATURE_PUSH: {"CI_COMMIT_BRANCH": FEATURE, "CI_PIPELINE_SOURCE": "push"},
    "feature schedule": {"CI_COMMIT_BRANCH": FEATURE, "CI_PIPELINE_SOURCE": "schedule"},
    "feature web": {"CI_COMMIT_BRANCH": FEATURE, "CI_PIPELINE_SOURCE": "web"},
    "feature full": {"CI_COMMIT_BRANCH": FEATURE, "CI_PIPELINE_SOURCE": "push", "FULL_PIPELINE": "1"},
    HOTFIX_PUSH: {"CI_COMMIT_BRANCH": "hotfix/1", "CI_PIPELINE_SOURCE": "push"},
    "merge request": {"CI_PIPELINE_SOURCE": "merge_request_event"},
    "other branch": {"CI_COMMIT_BRANCH": "spike/x", "CI_PIPELINE_SOURCE": "push"},
}
DEV_KINDS = {FEATURE_PUSH, "feature schedule", "feature web", "feature full", HOTFIX_PUSH}
PROD_KINDS = {"main push", "main schedule", "main web", "tag"}
NO_ENVIRONMENT_KINDS = {"merge request", "other branch"}


class RulesError(Exception):
    pass


# --- YAML with GitLab's !reference tag -------------------------------------------------------------------------------
class _Reference:
    def __init__(self, path: list[str]) -> None:
        self.path = path


class _Loader(yaml.SafeLoader):
    pass


def _construct_reference(loader: yaml.SafeLoader, node: yaml.Node) -> _Reference:
    if not isinstance(node, yaml.SequenceNode):
        raise RulesError("!reference takes a list")
    return _Reference([str(part) for part in loader.construct_sequence(node)])


_Loader.add_constructor("!reference", _construct_reference)


def _target(reference: _Reference, root: Mapping[str, Any]) -> Any:
    target: Any = root
    for part in reference.path:
        if not isinstance(target, Mapping) or part not in target:
            raise RulesError(f"!reference {reference.path} does not exist")
        target = target[part]
    return target


def _resolve_list(items: list[Any], root: Mapping[str, Any]) -> list[Any]:
    out: list[Any] = []
    for item in items:
        resolved = _resolve(item, root)
        if isinstance(item, _Reference) and isinstance(resolved, list):
            out.extend(resolved)  # GitLab flattens a referenced list into the list that holds it
        else:
            out.append(resolved)
    return out


def _resolve(node: Any, root: Mapping[str, Any]) -> Any:
    if isinstance(node, _Reference):
        return _resolve(_target(node, root), root)
    if isinstance(node, dict):
        return {key: _resolve(value, root) for key, value in node.items()}
    if isinstance(node, list):
        return _resolve_list(node, root)
    return node


def load(text: str) -> dict[str, Any]:
    doc = yaml.load(text, Loader=_Loader)  # noqa: S506 - _Loader is a SafeLoader with one extra tag
    if not isinstance(doc, dict):
        raise RulesError("the pipeline file is not a mapping")
    resolved: dict[str, Any] = _resolve(doc, doc)
    return resolved


# --- GitLab rules:if expressions (the subset this pipeline uses) ------------------------------------------------------
# one small pattern per kind of token, tried in order (group 1 is the token's text)
_TOKENS = [
    ("var", re.compile(r"(\$\w+)")),
    ("dq", re.compile(r'"([^"]*)"')),
    ("sq", re.compile(r"'([^']*)'")),
    ("re", re.compile(r"/((?:\\.|[^/\\])+)/")),
    ("op", re.compile(r"(==|!=|=~|!~|&&|\|\||\(|\))")),
    ("null", re.compile(r"(null)")),
]


class _Pattern:
    def __init__(self, source: str) -> None:
        self.regex = re.compile(source)


Value = str | None | _Pattern


def _tokens(expression: str) -> list[tuple[str, str]]:
    out: list[tuple[str, str]] = []
    position = 0
    while position < len(expression):
        if expression[position].isspace():
            position += 1
            continue
        found = next(((kind, m) for kind, regex in _TOKENS if (m := regex.match(expression, position))), None)
        if found is None:
            raise RulesError(f"cannot read the rule {expression!r} at column {position}")
        kind, match = found
        position = match.end()
        out.append((kind, match.group(1)))
    return out


class _Parser:
    def __init__(self, expression: str, variables: Mapping[str, str]) -> None:
        self.expression = expression
        self.tokens = _tokens(expression)
        self.index = 0
        self.variables = variables

    def _peek(self) -> tuple[str, str] | None:
        return self.tokens[self.index] if self.index < len(self.tokens) else None

    def _take(self) -> tuple[str, str]:
        token = self._peek()
        if token is None:
            raise RulesError(f"the rule {self.expression!r} ends early")
        self.index += 1
        return token

    def _is_op(self, *ops: str) -> bool:
        token = self._peek()
        return token is not None and token[0] == "op" and token[1] in ops

    def parse(self) -> bool:
        value = self._or()
        if self._peek() is not None:
            raise RulesError(f"the rule {self.expression!r} has text left over")
        return _truthy(value)

    def _or(self) -> Value | bool:
        value = self._and()
        while self._is_op("||"):
            self._take()
            right = self._and()
            value = _truthy(value) or _truthy(right)
        return value

    def _and(self) -> Value | bool:
        value = self._comparison()
        while self._is_op("&&"):
            self._take()
            right = self._comparison()
            value = _truthy(value) and _truthy(right)
        return value

    def _comparison(self) -> Value | bool:
        left = self._atom()
        if not self._is_op("==", "!=", "=~", "!~"):
            return left
        op = self._take()[1]
        right = self._atom()
        if op in ("==", "!="):
            if isinstance(left, (bool, _Pattern)) or isinstance(right, (bool, _Pattern)):
                raise RulesError(f"the rule {self.expression!r} compares something that is not a value")
            return (left == right) == (op == "==")
        if not isinstance(right, _Pattern) or isinstance(left, (bool, _Pattern)):
            raise RulesError(f"the rule {self.expression!r} needs a /pattern/ on the right of {op}")
        found = left is not None and right.regex.search(left) is not None
        return found == (op == "=~")

    def _atom(self) -> Value | bool:
        kind, text = self._take()
        if kind == "var":
            return self.variables.get(text[1:])
        if kind in ("dq", "sq"):
            return text
        if kind == "re":
            return _Pattern(text)
        if kind == "null":
            return None
        if kind == "op" and text == "(":
            value = self._or()
            if not self._is_op(")"):
                raise RulesError(f"the rule {self.expression!r} has an unclosed bracket")
            self._take()
            return value
        raise RulesError(f"the rule {self.expression!r} has an unexpected {text!r}")


def _truthy(value: Value | bool) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, _Pattern):
        raise RulesError("a /pattern/ stands alone in a rule")
    return value is not None and value != ""


def evaluate(expression: str, variables: Mapping[str, str]) -> bool:
    return _Parser(expression, variables).parse()


# --- path patterns ---------------------------------------------------------------------------------------------------
def _alternatives(pattern: str) -> list[str]:
    """`{a,b}` expanded (GitLab's patterns do not nest braces)."""
    found = re.search(r"\{([^{}]*)\}", pattern)
    if found is None:
        return [pattern]
    head, tail = pattern[: found.start()], pattern[found.end() :]
    return [out for choice in found[1].split(",") for out in _alternatives(head + choice + tail)]


def path_matches(pattern: str, path: str) -> bool:
    """One `changes:` pattern against one path: `**/` is any number of directories, `*` stays within one."""
    tokens = {"**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]"}
    for choice in _alternatives(pattern):
        parts = re.split(r"(\*\*/|\*\*|\*|\?)", choice)
        if re.fullmatch("".join(tokens.get(part) or re.escape(part) for part in parts), path):
            return True
    return False


def change_patterns(rule: Mapping[str, Any]) -> list[str]:
    changes = rule["changes"]
    return [str(item) for item in (changes["paths"] if isinstance(changes, Mapping) else changes)]


def sample_paths(doc: Mapping[str, Any]) -> list[str]:
    """One example file per path pattern used by any job's rules."""
    samples = set()
    for job in jobs_of(doc).values():
        for rule in job.get("rules") or []:
            for pattern in change_patterns(rule) if "changes" in rule else []:
                for choice in _alternatives(pattern):
                    samples.add(choice.replace("**/", "dir/").replace("*", "file").replace("?", "x"))
    return sorted(samples)


# --- rules, jobs, pipelines ------------------------------------------------------------------------------------------
def _changed(rule: Mapping[str, Any], changes_match: bool | str) -> bool:
    if isinstance(changes_match, bool):
        return changes_match
    return any(path_matches(pattern, changes_match) for pattern in change_patterns(rule))


def rules_when(holder: Mapping[str, Any], variables: Mapping[str, str], changes_match: bool | str) -> str | None:
    """`when` of the first matching rule ("never" and no match give None). No `rules`: the holder's own `when`.
    `changes_match`: every path rule matches (True), none does (False), or the one path the push touches."""
    default = str(holder.get("when", "on_success"))
    rules = holder.get("rules")
    if rules is None:
        return None if default == "never" else default
    for rule in rules:
        if "if" in rule and not evaluate(str(rule["if"]), variables):
            continue
        if "changes" in rule and not _changed(rule, changes_match):
            continue
        when = str(rule.get("when", default))
        return None if when == "never" else when
    return None


def jobs_of(doc: Mapping[str, Any]) -> dict[str, dict[str, Any]]:
    return {
        name: body
        for name, body in doc.items()
        if not name.startswith(".") and name not in RESERVED and isinstance(body, dict)
    }


def environment_name(job: Mapping[str, Any]) -> str | None:
    environment = job.get("environment")
    if isinstance(environment, dict):
        return str(environment.get("name")) if environment.get("name") else None
    return str(environment) if environment else None


def required_needs(job: Mapping[str, Any]) -> list[str]:
    out = []
    for need in job.get("needs") or []:
        if isinstance(need, str):
            out.append(need)
        elif isinstance(need, dict) and "job" in need and not need.get("optional", False) and "project" not in need:
            out.append(str(need["job"]))
    return out


def pipeline(doc: Mapping[str, Any], variables: Mapping[str, str], changes_match: bool | str) -> dict[str, str] | None:
    """Job name -> `when` for one pipeline; None when the workflow rules create no pipeline."""
    workflow = doc.get("workflow") or {}
    if "rules" in workflow and rules_when(workflow, variables, changes_match) is None:
        return None
    out = {}
    for name, job in jobs_of(doc).items():
        when = rules_when(job, variables, changes_match)
        if when is not None:
            out[name] = when
    return out


def touches_dev(name: str, job: Mapping[str, Any]) -> bool:
    # signing and the promotion record read the project signing key: the same lines as a dev deploy
    return environment_name(job) == "dev" or name.startswith(("sign:", "record:dev"))


def _definition_problems(jobs: Mapping[str, Mapping[str, Any]]) -> list[str]:
    """What is wrong whatever the kind of pipeline: prod stages and the prod environment belong together."""
    problems = []
    for name, job in jobs.items():
        if job.get("stage") in PROD_STAGES and environment_name(job) != PROD:
            problems.append(f"{name}: a job of stage {job['stage']} must declare the prod environment")
        if environment_name(job) == PROD and job.get("stage") not in PROD_STAGES:
            problems.append(f"{name}: the prod environment belongs to the prod stages only")
    if DEPLOY_PROD not in jobs or "deploy:dev" not in jobs:
        problems.append("deploy:dev and deploy:prod must both be defined")
    return problems


def _job_problems(
    kind: str, name: str, job: Mapping[str, Any], included: Mapping[str, str], defined: set[str]
) -> list[str]:
    """What is wrong with one job being part of one kind of pipeline."""
    problems = [
        f"{name} needs {need}, which is not in the pipeline"
        for need in required_needs(job)
        if need in defined and need not in included
    ]
    environment = environment_name(job)
    if touches_dev(name, job) and kind not in DEV_KINDS:
        problems.append(f"{name} touches dev outside feature/project and hotfix/*")
    if environment == PROD and kind not in PROD_KINDS:
        problems.append(f"{name} touches prod outside main and v* tags")
    if name.startswith("build:") and kind in PROD_KINDS:
        problems.append(f"{name} builds an image on the release line")
    if environment is not None and kind in NO_ENVIRONMENT_KINDS:
        problems.append(f"{name} has an environment")
    return problems


def _deploy_prod_problems(kind: str, included: Mapping[str, str]) -> list[str]:
    if kind not in PROD_KINDS:
        return []
    when = included.get(DEPLOY_PROD)
    if when is None:
        return ["deploy:prod is missing"]
    if kind != "tag" and when != "manual":
        return [f"deploy:prod must be manual on main (it is {when})"]
    return []


def _pipeline_problems(doc: Mapping[str, Any], kind: str, changes_match: bool | str) -> list[str]:
    jobs = jobs_of(doc)
    if isinstance(changes_match, str):
        label = f"{kind} (only {changes_match} changed)"
    else:
        label = f"{kind} ({'every' if changes_match else 'no'} path rule matching)"
    included = pipeline(doc, SCENARIOS[kind], changes_match)
    if included is None:
        return [f"{label}: the workflow rules create no pipeline"]
    problems = []
    for name in included:
        problems += _job_problems(kind, name, jobs[name], included, set(jobs))
    if DEPLOY_PROD in jobs:
        problems += _deploy_prod_problems(kind, included)
    return [f"{label}: {problem}" for problem in problems]


def check(doc: Mapping[str, Any]) -> list[str]:
    jobs = jobs_of(doc)
    problems = _definition_problems(jobs)
    changes: list[bool | str] = [True, False, *sample_paths(doc)]
    for kind in SCENARIOS:
        for changes_match in changes:
            problems += _pipeline_problems(doc, kind, changes_match)
    # the dev class must not be empty, or the checks above prove nothing
    for kind in (FEATURE_PUSH, HOTFIX_PUSH):
        included = pipeline(doc, SCENARIOS[kind], changes_match=True) or {}
        if not any(touches_dev(name, jobs[name]) for name in included):
            problems.append(f"{kind}: no job touches dev (deploy:dev lost its rule?)")
    return sorted(set(problems))


def summary(doc: Mapping[str, Any]) -> list[str]:
    lines = []
    for kind, variables in SCENARIOS.items():
        included = pipeline(doc, variables, changes_match=True) or {}
        marked = [f"{n}{' (manual)' if w == 'manual' else ''}" for n, w in included.items()]
        deploys = [m for m in marked if environment_name(jobs_of(doc)[m.split(" ")[0]]) is not None]
        lines.append(f"{kind:<17} {len(included):>2} jobs; environment jobs: {', '.join(deploys) or 'none'}")
    return lines


def main(argv: list[str]) -> int:
    path = Path(argv[0]) if argv else ROOT / ".gitlab-ci.yml"
    try:
        doc = load(path.read_text())
        problems = check(doc)
    except (RulesError, yaml.YAMLError) as error:
        print(f"pipeline-rules: {error}", file=sys.stderr)
        return 1
    print("\n".join(summary(doc)))
    for problem in problems:
        print(f"PIPELINE RULE VIOLATION: {problem}", file=sys.stderr)
    if not problems:
        print(f"pipeline-rules: {len(SCENARIOS)} kinds of pipeline checked, no violation")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
