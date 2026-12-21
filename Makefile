# AegisPulse unified task runner (PROJECT.md §9.5). CI logic lives in ci/*.sh; this file only dispatches.

# Toolchain resolution: prefer Homebrew node@24 / openjdk@25 when present (keg-only installs), plus corepack shims.
NODE24_BIN := $(wildcard /opt/homebrew/opt/node@24/bin)
JDK25_HOME := $(wildcard /opt/homebrew/opt/openjdk@25)
# PATH entries containing spaces (e.g. editor extensions under "Application Support") are dropped for recipes: make
# splits SHELL on whitespace, so such an entry would break every target.
SAFE_PATH := $(shell printf '%s' "$$PATH" | tr ':' '\n' | grep -v ' ' | paste -sd: -)
export PATH := $(CURDIR)/.tools/bin$(if $(NODE24_BIN),:$(NODE24_BIN)):$(SAFE_PATH)
ifneq ($(JDK25_HOME),)
export JAVA_HOME := $(JDK25_HOME)
endif
# make 3.81 resolves direct commands with its startup PATH; routing through env makes the exported PATH effective.
SHELL := env PATH=$(PATH) /bin/bash
.DEFAULT_GOAL := help

COMPOSE := docker compose --env-file .env -f deploy/compose/docker-compose.yml
ENV ?= dev

define not_yet
	@echo "make $@: not available yet — delivered in $(1) (PROJECT.md §11)." >&2; exit 2
endef

.PHONY: help
help: ## List targets
	@awk 'BEGIN{FS=":.*## "} /^[a-zA-Z0-9_-]+:.*## /{printf "  \033[36m%-18s\033[0m %s\n",$$1,$$2}' $(MAKEFILE_LIST)

# ---------------------------------------------------------------- setup
.PHONY: bootstrap env
bootstrap: ## Verify toolchains, enable pnpm (corepack), install git hooks, install deps
	@scripts/dev/bootstrap.sh
	pnpm install
	uv sync --all-groups

env: ## Create a local-only .env with generated secrets (never from Infisical; ADR-0012)
	@scripts/dev/gen-local-secrets.sh

# ---------------------------------------------------------------- local stack
.PHONY: up down reset ps logs
up: .env ## Start the local compose stack and wait for health
	$(COMPOSE) up -d
	@scripts/dev/compose-wait.sh

down: ## Stop the local stack (keeps volumes)
	$(COMPOSE) down

reset: ## Stop the local stack and DELETE local volumes
	$(COMPOSE) down -v --remove-orphans

ps: ## Show local stack status
	$(COMPOSE) ps

logs: ## Tail local stack logs (SERVICE=name to filter)
	$(COMPOSE) logs -f --tail=100 $(SERVICE)

.env:
	@scripts/dev/gen-local-secrets.sh

# ---------------------------------------------------------------- quality
.PHONY: lint lint-node lint-python lint-java lint-shell typecheck format check test test-unit test-integration test-e2e build prepush
lint: lint-shell lint-node lint-python lint-java check ## All linters + guardrail checks

lint-shell:
	@ci/lint-shell.sh
lint-node:
	@ci/lint-node.sh
lint-python:
	@ci/lint-python.sh
lint-k8s: ## Phase 9 manifests: kustomize build | kubeconform, cross-env isolation, trivy config, budget, secret refs
	@ci/lint-k8s.sh
prepush: ## Local pre-push gates: GitLab SAST semgrep + check:sast, sast:custom, lint:manifests (needs Docker)
	@ci/prepush.sh
lint-java:
	@ci/lint-java.sh

check: ## Guardrail checks (boundaries, migrations, resource budget) + their self-tests
	@ci/check-boundaries.sh
	@ci/check-migrations.sh
	@ci/check-resource-budget.sh
	@ci/tests/run.sh

typecheck: ## Type checks (TS workspaces + mypy)
	pnpm run typecheck
	uv run mypy $$(git ls-files -co --exclude-standard '*.py' | grep -v -e '/generated/' -e '^ci/semgrep/tests/')

format: ## Auto-format (Prettier + Ruff)
	pnpm run format
	uv run ruff format .

test: test-unit ## Alias for test-unit

test-unit: ## Unit suites (Vitest / JUnit / pytest)
	@ci/test-node.sh
	@ci/test-python.sh
	@ci/test-java.sh

test-integration: ## Testcontainers suites (requires Docker; no compose stack needed)
	pnpm run test:integration
	./gradlew --no-daemon integrationTest
	uv run pytest -q -m integration packages/py-platform/tests/integration services/risk-scoring/tests/integration services/doc-extraction/tests/integration services/data-intel/tests/integration

test-e2e: ## E2E + security suites against the compose stack (make up first; grows per phase)
	@scripts/dev/test-e2e.sh

build: ## Build all workspaces
	pnpm run build
	./gradlew --no-daemon assemble

# ---------------------------------------------------------------- data & contracts
.PHONY: migrate seed contracts eval eval-suites
migrate: ## Flyway (5 schemas) + migrate-mongo + RabbitMQ topology (local)
	@scripts/dev/pg-bootstrap.sh
	$(COMPOSE) --profile tools run --rm --build migrate
	@scripts/dev/migrate-local.sh
	@# Broker grants after the topology: topic permissions need the exchanges to exist (fresh broker / clean state).
	$(COMPOSE) run --rm --no-deps -e REQUIRE_TOPIC_PERMISSIONS=1 rabbitmq-init
	@WAIT_PROBE=readyz scripts/dev/compose-wait.sh
seed: ## Seed demo tenants/entities/watchlists via the API (re-runnable; make up + registry-bootstrap first)
	@scripts/dev/seed.sh
contracts: ## Validate contracts + regenerate TS/Python types (fails in CI on generated drift)
	@ci/contract.sh
eval: ## Golden-dataset evaluation + gate (FR-EVAL-02/03): eval/reports/{ts}.json, exit 1 on failure; SUITE_REPORT=<vitest json> adds FR-EVAL-04; POST_URL=<gateway> TOKEN_FILE=<PA token file> posts to recordEvalRun
	uv run python -m eval.runner.evaluate --git-sha "$$(git rev-parse HEAD)" $(if $(SUITE_REPORT),--suite-report $(SUITE_REPORT)) $(if $(POST_URL),--post-url $(POST_URL) --token-file $(TOKEN_FILE))
eval-suites: ## FR-EVAL-04 adversarial + idempotency suites against the compose stack -> eval/reports/suites.json (for make eval SUITE_REPORT=)
	@mkdir -p eval/reports
	scripts/dev/test-e2e.sh security/webhooks-golden.spec.ts e2e/idempotency.e2e.test.ts --reporter=default --reporter=json --outputFile.json=$(CURDIR)/eval/reports/suites.json

# ---------------------------------------------------------------- runtime helpers
.PHONY: dev images demo demo-webhook demo-health-probe demo-upload demo-dlq demo-mvp check-dlq-alert check-alerts check-traces chaos trigger k3d-up k3d-smoke k3d-down env-sleep env-wake env-reset
dev: ## Run one service natively with hot reload against the compose stack (SERVICE=name; Ctrl-C restores the container)
	@test -n "$(SERVICE)" || { echo "usage: make dev SERVICE=<name>" >&2; exit 2; }
	@scripts/dev/dev-service.sh $(SERVICE)
images: ## Build all container images locally (tagged with the git sha; deploy/docker/*.Dockerfile)
	@scripts/dev/build-images.sh
demo: ## End-to-end demo scenario
	$(call not_yet,Phase 20)
demo-upload: ## Phase 5 demo: init → PUT → complete → VALIDATED, plus EICAR → QUARANTINED (make up + make seed first)
	@scripts/demo/upload.sh
demo-mvp: ## Phase 8 exit demo: transaction burst → ESCALATED case → audit verified; replay all routed messages 3× → zero duplicates; saga trace
	@uv run python scripts/demo/mvp_demo.py
demo-dlq: ## Phase 7 demo: ClamAV stopped → retries 1s/5s/30s → DLQ registry → restart → replay → VALIDATED (make seed first)
	@scripts/demo/dlq-demo.sh
check-dlq-alert: ## FR-MSG-04 local equivalent: evaluate the dlq-spike alerts against local OpenObserve + broker (exit 1 = firing)
	@uv run python scripts/dev/dlq_alert_check.py --only aegispulse-dlq-

check-alerts: ## §9.7 local equivalent: evaluate every alert in deploy/observability/alerts (exit 1 = firing, 2 = a query failed)
	@uv run python scripts/dev/dlq_alert_check.py
check-traces: ## NFR-07 trace completeness (local): every correlation id logged in the last RECENT min (default 15) is one trace tree
	@uv run python scripts/observability/trace_check.py --recent $(or $(RECENT),15)
demo-webhook: ## Phase 4 demo: signed webhook → 202 → event on aegispulse.ingress (make up + make seed first)
	@scripts/demo/webhook-demo.sh
demo-health-probe: ## §9.7 webhook health probe against the local stack: two signed probes, the second a 202 duplicate
	@scripts/demo/health-probe.sh
chaos: ## Chaos scenario against the local stack (SCENARIO=name; list: make chaos)
	@scripts/demo/chaos/run.sh $(SCENARIO)
trigger: ## Run a scheduler-trigger job against the local stack (JOB=name, e.g. ingestion-secret-expiry)
	@test -n "$(JOB)" || { echo "usage: make trigger JOB=<job>" >&2; exit 2; }
	$(COMPOSE) --profile tools run --rm --build scheduler-trigger $(JOB)
k3d-up: ## k3d parity cluster: the k3d-local overlay (stores, Jobs, every runtime) on a throwaway cluster; images from `make images`
	@scripts/dev/k3d.sh up
k3d-smoke: ## Smoke the k3d cluster through port-forwards (gateway /readyz + JWKS, console)
	@scripts/dev/k3d.sh smoke
k3d-down: ## Delete the k3d parity cluster
	@scripts/dev/k3d.sh down
env-sleep: ## Scale a non-prod namespace to zero, keeping data (ENV=dev|local; refuses prod)
	@ci/env-sleep.sh $(ENV)
env-wake: ## Wake a slept non-prod namespace, stores first (ENV=dev|local; refuses prod)
	@ci/env-wake.sh $(ENV)
env-reset: ## Wipe and reseed dev data (refuses prod); needs the Phase 10 deploy job to re-run the init Jobs
	@if [ "$(ENV)" = "prod" ]; then echo "refused: $@ never targets prod (ADR-0014)" >&2; exit 1; fi
	$(call not_yet,Phase 10)

# ---------------------------------------------------------------- tools
.PHONY: objectstore-compat
objectstore-compat: ## ADR-0011 S3 compatibility check against the local object store
	@set -a; . ./.env; set +a; uv run --with boto3 --with requests scripts/dev/objectstore_compat.py \
	  --endpoint http://localhost:9000 --admin-key "$$S3_ADMIN_ACCESS_KEY" --admin-secret "$$S3_ADMIN_SECRET_KEY" \
	  --scoped-key "$$S3_INGESTION_ACCESS_KEY" --scoped-secret "$$S3_INGESTION_SECRET_KEY" \
	  --bucket aegispulse-local-raw --scoped-prefix raw/webhooks/

# ---------------------------------------------------------------- local LLM offload (workstation only; docs/steering/local-llm.md)
.PHONY: llm-setup llm-check llm llm-stats test-unit-brief test-integration-brief test-e2e-brief
LLM := python3 scripts/llm/ollama_offload.py
llm-setup: ## Pull the local Ollama models named in .claude/ollama/routing.toml
	@command -v ollama >/dev/null || { echo "ollama not installed (brew install ollama)" >&2; exit 2; }
	@for m in $$($(LLM) models); do ollama pull "$$m" || exit 1; done
	@$(LLM) check
llm-check: ## Verify the Ollama server and configured models (exit 3 = unavailable; Claude falls back)
	@$(LLM) check
llm: ## Run a local-LLM task: TASK=summarize-log FILE=path (or DIFF=1 / STAGED=1) Q="..."; no TASK lists tasks
	@if [ -z "$(TASK)" ]; then $(LLM) tasks; else $(LLM) run $(TASK) $(if $(FILE),-f $(FILE)) $(if $(DIFF),--diff) $(if $(STAGED),--staged) $(if $(Q),-q "$(Q)"); fi
llm-stats: ## Estimated Claude context kept out by local offloads
	@$(LLM) stats
# Brief variants (default in sessions, project-manager definition of done): full log to BRIEF_LOG_DIR, exit code +
# local triage on stdout (tail -60 when Ollama is unavailable). Same exit code as the full target.
test-unit-brief: ## make test-unit, printing only exit code + log path + local triage
	@scripts/llm/brief.sh unit $(MAKE) --no-print-directory test-unit
test-integration-brief: ## make test-integration, printing only exit code + log path + local triage
	@scripts/llm/brief.sh integration $(MAKE) --no-print-directory test-integration
test-e2e-brief: ## make test-e2e, printing only exit code + log path + local triage
	@scripts/llm/brief.sh e2e $(MAKE) --no-print-directory test-e2e
