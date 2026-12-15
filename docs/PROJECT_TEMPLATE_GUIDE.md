# PROJECT_TEMPLATE_GUIDE.md

> This guide defines the structure, intent and content of `PROJECT.md`, `CLAUDE.md` and the AI governance constructs around them, for any AI-assisted software project: a commercial product, an internal tool, a startup MVP, a platform or infrastructure service, an open-source library, a data/ML system, or a portfolio piece. Claude Code (or any AI coding assistant) uses it to scaffold a new project from an idea, and then to run that project's plan spec-first.
>
> **Reference projects** (portfolio-scale examples; the practices apply at any scale): [PixiCred](https://github.com/ryanwaite28/ai-projects-pixicred/blob/main/PROJECT.md) · [Duseum](https://github.com/ryanwaite28/ai-projects-duseum/blob/main/PROJECT.md) · [Qulene](https://github.com/ryanwaite28/ai-projects-qulene/blob/main/PROJECT.md) · **AegisPulse** (this repository: the fullest application of this guide, with polyglot services, homelab k3s and GitLab CI)
>
> **Revision 2 (2026-12-15).** Revised with what building AegisPulse through Phase 17 taught: the conventions sections, the completion gate and status ledger, slices, the manual-step register, product and execution skills, the decision protocol, CI triage, cheaper verification, and how the agent works without supervision. It also widened the scope from portfolio projects to any project, through the [Project Profile](#project-profile--scaling-the-guide) section. Sections marked **(R2)** are new or substantially changed.

---

## Purpose

`PROJECT.md` is the **single source of truth** for a project. Every architectural decision, data model, API and messaging contract, infrastructure configuration, business rule and implementation plan lives there. AI assistants generate specs, tasks and code directly from it. **If something is not specified in `PROJECT.md`, it is not decided**: the assistant proposes an amendment instead of inventing a pattern.

`CLAUDE.md` is the **AI session primer**. It is short and opinionated, and tells Claude Code how to behave in the repo: where things are decided, how to run things, the layering rules, the workflow for any change, what never to do, and which model to use for which work.

The **AI governance constructs** (steering docs, ADRs, spec and evidence templates, role, workflow, product and execution skills, review agents, hooks, runbooks, changelog; see [AI Governance & Consistency Constructs](#ai-governance--consistency-constructs)) put `PROJECT.md` into practice and enforce it. They make every session produce consistent, traceable work, and they let sessions run for a long time without supervision. They are generated with `PROJECT.md` and never contradict it.

Throughout this guide, **owner** means whoever has final decision authority over the project: an individual developer, a product owner, a tech lead, or a team. Name the owner, and who may approve what (releases, prod access, scope), in `PROJECT.md` §1.5.

---

## Project Profile & Scaling the Guide (R2)

The guide works for any kind of software project. The **principles never change**: one written source of truth, contracts before code, a clear split between transport adapters and the code that holds business logic, honest status backed by evidence, and decisions that are recorded rather than improvised. **How much of each section you write** depends on the project's profile. Choose the profile first, record it in §1.1, and list every section you shrink or omit, with the reason, in Appendix A. Leaving a section out silently is a defect. Shrinking it with a stated reason is fine.

| Profile | Typical shape | Emphasize | Scale down or omit |
|---|---|---|---|
| **Commercial product / SaaS** | multi-service or modular monolith, multiple environments, real users and SLAs | all sections; §3 SLOs, security, compliance, data retention; §9 release and rollback; §13 budget; on-call runbooks | nothing by default |
| **Internal tool / enterprise app** | one or a few services behind company SSO, company platform and standards | §1.5 stakeholders and approvers; company standards as binding inputs; §5.7 access; audit; §9 the company's CI/CD | §13 if hosting is centrally funded (say so); public API hardening if internal-only |
| **Startup MVP / prototype** | modular monolith, one deployed environment, fast iteration | §1.6 success criteria and the learning goals; §2 out-of-scope list; §4.3 deployed-now vs. target with scale-up triggers; §11 an early end-to-end slice | §5.8, multi-environment promotion, chaos and load suites (list them as later phases, not as nothing) |
| **Platform / infrastructure service** | APIs or operators consumed by other teams | §6 and §8 contracts and versioning; §3 compatibility, capacity and SLOs; §9 rollout and rollback | the frontend phase |
| **Library / SDK / CLI** | a package with no hosted runtime | §6 public API surface and the semantic-versioning policy, §8 as the public API reference, §14 compatibility matrix, §9 publishing and signing | §5 (replace with build and distribution), §7 if stateless, §10 compose stack, §13 hosting; the gateway/service rules become "public API layer vs. internal core" |
| **Data / ML system** | pipelines, models, batch and stream jobs | §1.4 deterministic rules, §7 data lineage and retention, §14 evaluation harness and golden datasets, §3 drift and quality metrics | the HTTP gateway, if there is no online API |
| **Mobile or desktop app** | client app plus a backend (or BaaS) | §2 UI FRs, offline and sync behavior, §3 accessibility and device support, store release in §9 | backend sections, when a managed backend is used (document its contracts instead) |
| **Portfolio / learning project** | production patterns at small, low-cost scale | honest scope notes, evidence packs, §4.2 vs. §4.3 trade-offs, near-zero cost at rest | nothing; scale is small but the rigor is the point |

**Mapping the layering rules to the profile.** The guide's examples use a gateway in front of several services, because that is the hardest case. The same rule applies to any shape:
- **Modular monolith:** one deployable unit, with transport (`http/`, `jobs/`, `cli/`) kept separate from `modules/<context>/{domain,service,db}`, and modules never reading each other's tables. The "named gateway" is the app's HTTP layer.
- **Library or CLI:** the public API and the command parser are the transport layer, and the core is the service and domain layer. No I/O in the domain code.
- **Single service:** the gateway and the service can share a deployable, but not a package. Handlers still parse input, call one action, and map the result.

**Scaling the governance constructs.** Every project gets `PROJECT.md`, `CLAUDE.md`, `AGENTS.md`, `CHANGELOG.md`, the steering docs, ADRs, spec and evidence templates, the workflow skills, the guard hook and the MR template. Add role skills only for the disciplines the stack really has. Add the product and execution skills, the manual-step register, the CI triage skill and the session recorder when the agent will run long sessions, when steps need credentials it doesn't hold, or when CI is slow or expensive. Choose the deployment target (cloud provider, Kubernetes, PaaS, serverless, app store, package registry) from the inputs. The AWS defaults below are only defaults.

---

## Inputs & Repository Context Documents (R2)

Before writing anything, gather the inputs and put them in the repo, so every later session can re-read them:

| Input | Location | Role |
|---|---|---|
| Concept brief, product requirements or RFC (the idea, goals, roadmap, success criteria) | `docs/<PROJECT>_CONCEPT.md` (AegisPulse: `docs/AEGIS_PULSE.md`) | Source of intent. Conflicts with this guide are resolved in Appendix A |
| Deployment / platform context (cluster, CI system, registry, secrets model, ingress, node roles, limits) | `docs/<PLATFORM>_CONTEXT.md` (AegisPulse: `docs/K3S_CONTEXT.md`) | **Binding** hard requirements |
| Internal libraries, SDKs or company standards the project must use | `docs/libs/<LIB>.md` | Binding API reference; review the pinned version and record the review in `docs/evidence/` |
| Shared platform tools (viewers, local LLM server, etc.) | `docs/<tool>-context.md` | Optional context |
| This guide | `docs/PROJECT_TEMPLATE_GUIDE.md` | How to write and run `PROJECT.md` |

`PROJECT.md`'s header table links to each of them.

---

## PROJECT.md — Section Guide

### Document Header (R2)

Start with:
- Project name and tagline, then `Project Master Document v1.0`.
- A blockquote: this is the single source of truth; AI tools generate code from it; "if it is not specified here, it is not decided: propose an amendment (§12 spec change protocol)"; ADRs record the *rationale* for decisions captured here, never decisions of their own.
- A metadata table:

  | | |
  |---|---|
  | **Author** | name and role |
  | **Source concept** | link |
  | **Deployment context** | link |
  | **Libraries** | links to `docs/libs/*` |
  | **Authoring guide** | link to this guide |
  | **Document status** | `v1.0 — baseline, all requirements PENDING` |
  | **Last updated** | a dated, newest-first log of every amendment: `YYYY-MM-DD (Phase N slice Nx: what changed, sections, ADR-xxxx)` |

The "Last updated" log is the amendment history the next session reads first. Every `/amend-project` and `/new-adr` adds an entry.

---

### Table of Contents

```
1. Project Overview
2. Functional Requirements
3. Non-Functional Requirements
4. System Architecture
5. Infrastructure & Resources            (AWS by default; adapt to the real target)
6. Software Design
7. Data Model
8. API Documentation
9. DevOps & Deployment
10. Local Development
11. Implementation Plan
12. Project Rules & AI-IDE Guidelines
13. Infrastructure Cost Estimates
14. Testing Plan
Appendix A — Source Reconciliation & Template Adaptations
Appendix B — Glossary
```

---

### Section 1 — Project Overview

**Purpose**: Establish what the project is, how it works end to end, and its identity.

- **1.1 What Is [Project]?** A scope note stating the project profile (product, internal tool, MVP, library, portfolio piece, …) and what is honestly in and out of reach at this stage, then a 2–3 sentence description of what the system does and its domain. This is the **product intent** that the `product-manager` skill uses to break ties.
- **1.2 How It Works.** A plaintext flow diagram (ASCII arrows `→`) of every major actor's journey from entry to outcome, including failure and alternate paths.
  ```
  ACTOR
    → Action step
    → Async/system step
    → Outcome A (happy path)
    → Outcome B (failure/alternate path)
  ```
- **1.3 Key Entities.** Table `Entity | Description`, plus the owning service for each.
- **1.4 Domain-Specific Logic (Deterministic Rules)** (R2). Number the subsections (`1.4.1`, `1.4.2`, …) so FRs and skills can cite them. Include every rule that must be testable and reproducible: scoring formulas, state machines with allowed transitions, classification rules (e.g. elevate-only severity), mock and synthetic data strategies, and the **roles and permissions matrix** (role × action × tenant scope). Later decisions cite these numbers.
- **1.5 Project Identity.** Name, profile, domain, owner and approvers (who decides scope, who may release, who holds prod access), URLs per environment (local, dev, staging, prod as applicable), account or cluster, region, environments, resource prefix, notification sender, and any compliance regime (SOC 2, HIPAA, PCI, GDPR) that applies.
- **1.6 Mission & Success Criteria.** One sentence on why the project exists (business outcome, user problem solved, capability provided, or for a portfolio piece the engineering skills it demonstrates), followed by measurable success criteria. Name every audience whose needs count as product value: end users, operators, internal stakeholders, API consumers, maintainers, and, for portfolio work, reviewers.

---

### Section 2 — Functional Requirements

**Purpose**: Enumerate every feature, traceable by ID.

**2.0 Conventions** (R2, mandatory first subsection):
- ID scheme `FR-{DOMAIN}-{NN}` and the list of domain codes with meanings.
- What "Owner" means: the service runtime that implements the business rule. The gateway only maps transport.
- The **status vocabulary** used everywhere (§11.0): `PENDING → SCAFFOLDED → SOURCE-IMPLEMENTED → MIGRATION-ADDED → UNIT-VERIFIED → INTEGRATION-VERIFIED → RUNTIME-VERIFIED`.
- Cross-cutting API conventions every FR inherits: pagination (`limit`/`cursor`/`nextCursor`), the optional `Idempotency-Key` on **all** mutations ("idempotent by X" makes it mandatory), the canonical envelope for events, and when mutations are audited.

**Subsections** (R2): one per feature domain, numbered `2.1`, `2.2`, …, and the heading names the owner: `### 2.4 Webhook Ingestion (Owner: services/ingestion; transport: gateway)`. Each requirement is one bullet: `- **FR-XXX-01**: …`.

**Last subsection: Explicitly Out of Scope (v1.0)** (R2). The product skill refuses to build anything listed there.

**Mandatory comprehensiveness**:
- Each FR describes complete behavior, not just the happy path: fields with formats and limits, validation, authorization (role × tenant), state transitions, idempotency key, persistence, events emitted, retry and failure behavior, security, observability, and the user-visible outcome with exact error codes (`409 TENANT_SLUG_TAKEN`).
- Cover creation, reads, updates, deletion, pagination and filtering, duplicates, cancellation, expiry, suspension, restoration, compensation, and forbidden paths where they apply.
- Keep transport contracts separate from domain rules. No FR may place business logic in controllers, handlers, workers, schedulers or the frontend.
- Each FR names the routes, contracts, migrations, repositories, service actions, outbox and event records, queues and DLQs, scheduled jobs, secrets, UI screens and deployment resources it introduces or changes.
- Each FR maps one-to-many to implementation specs (§11 and `docs/specs/`) and has testable acceptance criteria and runtime evidence.
- Status is honest. Files or route shells existing never make an FR complete (§11.0).
- **FR ids are stable.** New FRs are appended and ids are never renumbered. An amendment that changes an FR keeps its id and records the change in the "Last updated" log.

Notifications (email, push, chat) get their own subsection, with a numbered template for each message type.

---

### Section 3 — Non-Functional Requirements

**Purpose**: Cross-cutting, measurable constraints.

**Format** (R2): one `### NFR-NN — Title` heading per NFR, so skills and specs can cite it. Each one states target, limits, failure behavior and acceptance evidence.

**Always include** (adapt the wording to the platform):
- `NFR-01` Async processing · `NFR-02` Idempotency, deduplication & delivery semantics · `NFR-03` Cost efficiency (a budget or ceiling for each environment, and cost at rest) · `NFR-04` Testability & layering · `NFR-05` Local dev parity · `NFR-06` Environment isolation · `NFR-07` Observability (mandatory log fields, span names, metric names) · `NFR-08` Security · `NFR-09` **Service Layer Supremacy**

**Also include** (R2; AegisPulse needed every one of them):
- Reliability, retry tiers & DLQ policy
- Startup, shutdown, health & readiness: `/livez`, `/readyz` (own dependencies only), `/healthz`, dependency wait, migration-version check, secret fail-fast, graceful drain
- Data durability, backup & restore (with a restore drill)
- Schema & contract compatibility (expand/contract, envelope versioning)
- Type safety & code quality gates per language
- Capacity & resource limits: requests and limits per workload, a namespace budget, heap sizing rules
- Accessibility & responsive UI
- DevOps, IaC & release: immutable digests, SBOM, signing, scan gates, rollback
- **Environment behavior matrix**: a table of which NFRs apply to local, dev, CI and prod, and where behavior deliberately differs (e.g. chaos, load, DAST and data resets on dev only)

**Mandatory granularity**: each NFR becomes implementation tasks in §11 and verification evidence. An NFR is not complete until automated or runtime validation shows its measurable policy.

---

### Section 4 — System Architecture

- **4.1 Architecture Philosophy.** The two-tier division and the callout:
  ```
  > ⚠ Service Layer Supremacy — Core Architectural Rule
  > [explanation]
  ```
  It must say that non-service apps (workers, handlers, controllers, schedulers, webhook receivers) never open direct datastore connections, and call service APIs or contracts instead. Define:
  - **Dispatch Layer**: gateways and adapters only (API gateway, HTTP controllers, event consumers, scheduled triggers, webhook receivers, transport mappers).
  - **Orchestration Layer**: use-case coordinators *inside* service modules that sequence domain services, repositories and events. Cross-service sagas live in a dedicated orchestrator service. It is not a transport layer.
  - **Service Layer**: domain and application services only, never gateway or transport code.
- **4.2 Target Architecture.** An ASCII diagram of the architecture at the scale the project must eventually reach, with a "why this technology" note.
- **4.3 Deployed Architecture (current stage).** An ASCII diagram of what actually runs now (MVP, pilot, cost-optimized or portfolio deployment). If it equals the target, say so and skip the table; otherwise include the trade-off table `Concern | Target | Deployed now` and the trigger that moves each concern to its target form (load, users, revenue, compliance).
- **4.4 Async Event Flows.** Number them (`4.4.1`, …). One chain diagram per async operation:
  ```
  TRIGGER
    → [Handler] action
        → [Service] operation
            ├─ Path A → outcome
            └─ Path B → outcome
  ```
- **4.5 Local Development Architecture.** The local stack diagram.

---

### Section 5 — Infrastructure & Resources (R2)

**Purpose**: The IaC source of truth. Every resource the deploy creates is listed here. The default target is AWS (Lambda, SQS, RDS, Terraform). **When the inputs name another target, adapt the subsections and keep their intent** (see Platform adaptation). AegisPulse's mapping is shown in brackets.

- **5.1 Resource Naming Convention**: `{project}-{env}-{descriptor}`, with examples for every kind (workloads, CronJobs, queues, buckets, principals).
- **5.2 Standard Tags / Labels & Annotations**: Terraform tag block [Kubernetes recommended labels plus project annotations].
- **5.3 Resources Used**: `Service | Resource | Purpose`, every resource.
- **5.4 Compute Configuration**: `Lambda | Memory | Timeout | Trigger` [workloads: replicas, requests/limits, probes, node placement, and the namespace budget a CI check enforces].
- **5.5 Queue Configuration**: `Queue | Visibility Timeout | Max Receive | DLQ` [exchanges, queues, routing keys, retry tiers, DLQ, quorum or classic].
- **5.6 Datastore Configuration**: per environment (instance, HA, storage, backup, engine version), deployed now vs. target.
- **5.7 Identity, Least Privilege & Network Policy**: one dedicated execution role per workload, never shared. Split it as the platform needs, for example [5.7.1 Kubernetes ServiceAccounts/RBAC · 5.7.2 datastore principals and grants per schema · 5.7.3 broker users with per-exchange and topic permissions · 5.7.4 the **service-to-service call allowlist** (which caller may invoke which action) · 5.7.5 ingress and NetworkPolicy matrix].
- **5.8 Target Mapping**: when what runs now differs from the target (a homelab, a single-region MVP, a cheaper managed tier), map each deployed resource to its target equivalent (e.g. k3s → EKS, RabbitMQ → Amazon MQ, single-AZ → Multi-AZ).
- **5.9 DNS & Edge**: hostnames per environment, tunnel or CDN, WAF, body-size and timeout limits of the edge.

---

### Section 6 — Software Design

- **6.1 Repository Structure.** The full directory tree. It must separate a **named transport entrypoint** (gateway, app HTTP layer, CLI or public API) from **named business modules or services**. The multi-service layout below is the fullest case; for a monolith, library or CLI, use the mapping in [Project Profile](#project-profile--scaling-the-guide) and keep the same separation:
  ```text
  gateway/<framework>-http/     # single external HTTP/BFF/SSE/webhook entrypoint
    src/modules/ (controllers)  # transport adapters only
    src/clients/                # typed service clients
    src/common/                 # guards, pipes, interceptors, mappers
  services/<bounded-context>/   # business runtime that owns its data
    src/domain/                 # pure rules, no I/O
    src/service/                # use cases; src/service/orchestrators/ for multi-step
    src/db/                     # repositories / query adapters
    src/adapters/{http,amqp}/   # internal transport adapters (parse → one action → map)
    db/migrations/              # versioned migrations owned by this service
  packages/contracts/           # OpenAPI, AsyncAPI, JSON Schema, topology, generated/
  packages/<lang>-platform/     # shared technical kits: no business vocabulary
  workers/<trigger>/            # CronJob/scheduler triggers: call one action, no datastore
  apps/<client>/                # browser or mobile client
  deploy/                       # compose, k8s base/overlays/components, bootstrap, docker
  ci/                           # one script per CI step + self-tests
  scripts/                      # dev, demo, ops, secrets tooling
  tests/{e2e,security,load,chaos}/
  eval/                         # golden datasets and evaluation harness (ML projects)
  docs/                         # adr, specs, evidence, steering, runbooks, sessions, libs
  ```
  Never use an ambiguous `api-*` or `app-*` directory as the sole entrypoint, and never mix gateway and service code in one package.
- **6.2 Service Layer Internal RPC Contract.** The complete `ServiceAction` union, grouped by owning service. Every action is invoked by dispatch adapters and implemented by service-layer modules only. (R2) Make it **machine-checked**: the union is generated from the internal OpenAPI `operationId`s, and the contract build fails when it differs from the list in this section.
- **6.3 Tech Stack.** `Layer | Technology` per runtime. Exact versions go in `docs/steering/tech.md`, not here.
- **6.4 Canonical Event Envelope** (R2, if the project has messaging): a versioned JSON Schema (`schemaVersion`), the ids (UUIDv7 for events), tenant, correlation and causation ids, producer identity, the DLQ-only headers, and the rule that binaries never travel on the broker (pointers only).
- **6.5 Messaging Topology & Consumer Kit** (R2): topology declared once in `packages/contracts/topology/` and asserted by a migration step, **never declared at runtime**; the shared consumer and publisher kit (retry, DLQ, confirms, dedup).
- **6.6 Transactional Outbox** (R2): table shape, relay, confirms, ordering, and the exception for storeless services (deterministic id + publisher confirms).
- **6.7 Event Catalog** (R2): `Routing key | Producer | Consumers | Payload schema`.
- **6.8 Error Model** (R2): typed errors and result types; consumer error classes (transient → retry, permanent → DLQ, poison → DLQ, duplicate → ack).
- **6.9 Configuration** (R2): typed, validated, fail-fast config from env. Every env var is listed in §10.4.

---

### Section 7 — Data Model

**Format**: one `#### tablename` per table with a production-ready `CREATE TABLE` block (types, constraints, defaults, indexes, comments).

**Always include**:
- `UUID DEFAULT gen_random_uuid()` primary keys (time-ordered UUIDv7 where producers generate ids), `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`.
- FK constraints, indexes on FKs and WHERE columns, unique indexes for idempotency keys, comments on non-obvious columns.

**Structure** (R2):
- **7.0 Shared Per-Schema Objects**: `outbox_events`, `processed_messages` (consumer dedup), `idempotency_records`, `set_updated_at()`, RLS helpers. They are created in every service schema by its baseline migration.
- **7.N Schema `<name>` (Owner: `<service>`)**: one schema per owning service. No service reads another's schema.
- Row-level security policies for tenant isolation where multi-tenant; cross-tenant work only through audited SECURITY DEFINER functions.
- Non-relational stores, each with its owner: document collections (validators, indexes, TTL), the cache keyspace (prefix per owner, ACL per principal), and the object storage layout (bucket, prefix per owner, key format).

---

### Section 8 — API Documentation

- **8.1 Base URLs**: `Environment | API URL | Web App URL` (local, dev, prod).
- **8.2 Response Envelope**: success and error shapes, including the field-level `details[]` shape.
- **8.3 Endpoints**: grouped by domain, `Method | Path | Description | Action`, 🔒 for authenticated routes, required roles, and how tokens are validated (issuer, audience, JWKS, token types).
- **8.4 Error Codes**: `Code | HTTP Status | Meaning`, covering domain errors plus `UNAUTHORIZED`, `FORBIDDEN`, `VALIDATION_ERROR`, `NOT_FOUND` variants, `METHOD_NOT_ALLOWED`, `RATE_LIMITED`, `IDEMPOTENCY_KEY_REUSED`, `DEPENDENCY_UNAVAILABLE`, `INTERNAL_ERROR`.

(R2) The public OpenAPI is the wire truth. Every operation carries examples that `make contracts` validates against their schemas, the bundled spec is served by the gateway, and a schema-based fuzzer (e.g. Schemathesis) runs against it in the hardening phase. Plan this from the start: retrofitting examples and limits onto ~100 operations took several slices in AegisPulse.

---

### Section 9 — DevOps & Deployment

- **9.1 Environments**: `Environment | Purpose | Compute | Deployed from`.
- **9.2 CI/CD**: the full pipeline as a code block (stages, gates, manual approvals, migrations), backend and frontend. Keep the pipeline file declarative: every job calls `ci/{verb}-{thing}.sh`.
- **9.3 Bootstrap (one-time)**: Terraform remote-state bootstrap [cluster bootstrap scripts]. Steps that need credentials the agent never holds are **🛑 MANUAL (MB-xx)** and link to the manual-step register.
- **9.4 Tooling & Module Assessment**: external modules and tools considered, and the decision.
- **9.5 Build & Task Commands**: the `Makefile` (or npm scripts) as the single interface. Targets for later phases exit `2` with "delivered in Phase N", so they never fake success.
- **9.6 Release, Versioning & Rollback** (R2): SemVer tags, the changelog move, immutable digests, rollback procedure and drill.
- **9.7 Monitoring & Alerting Configuration** (R2): alerts as code, where they load, who gets them.
- **9.8 Repository & Branch Strategy** (R2): see [Branching & release model](#branching--release-model).

---

### Section 10 — Local Development

- **10.1 Prerequisites**: exact toolchain versions (pinned files such as `.nvmrc`, `.python-version`, Gradle toolchain).
- **10.2 Starting the Stack**: `make bootstrap`, `make env`, `make up`, `make migrate`, `make seed`.
- **10.3 docker-compose.yml (summary)**: every infra service plus every runtime, with healthchecks.
- **10.4 Environment Variables (`.env.example`)**: every variable with an example value and comment, grouped per runtime, marked local-only or secret-manager-sourced. (R2) Every variable names **which runtimes read it**, and no code may read a variable that is not listed here. The local `.env` is **generated** with throwaway secrets (`make env`), never exported from the real secret manager.
- **10.5 Testing the Async Flow Locally**: `curl` (or helper script) examples covering the main journey, including expected answers and the duplicate case.

---

### Section 11 — Implementation Plan (R2: most changed)

**Purpose**: A phased, work-backwards plan whose checklist **is** the project's status.

#### 11.0 Completion Gate, Evidence & Status Ledger (mandatory first subsection)

1. **Status vocabulary** (per FR, item and phase), defined once, with what each level proves. Add environment-qualified phase states for staged verification: `COMPLETE (local)`, `COMPLETE (dev)`, `COMPLETE`.
2. **Runtime Completion Gate**: numbered items a phase must meet. Typical items:
   1. source and migrations pushed with a green pipeline and no contract drift;
   2. clean-state start (`make reset && make up && make migrate`) passes readiness, and later in each deployed environment too;
   3. real dependencies in integration and E2E suites (no mocks);
   4. async behavior verified (outbox, 3× redelivery idempotency, retry → DLQ);
   5. security checks for the phase;
   6. logs, traces and metrics visible, with alerts where required;
   7. UI flows exercised (Playwright);
   8. deployed-environment verification and promotion;
   9. an evidence file committed.
3. **Owner decisions** that change the order of verification are recorded here, dated (e.g. "local verification gates each slice; dev verification follows after the last phase").
4. **Status ledger**: `Phase | Name | Status | Evidence`, one row per phase, with a status line that says what is proven, what is open, and where open items were carried. Updated in the same change as the status, and mirrored in `CHANGELOG.md` under `Status`.
5. A mapping from the source concept's roadmap to these phases.

#### Phase structure

```markdown
### Phase N — Name

**Goal:** one sentence.

#### FR-XXX-01 / FR-XXX-02 — Shared lifecycle
- [ ] Migration `V3__tenants.sql` (tables, RLS, indexes §7.1)
- [ ] Domain: … (pure, table/property tests)
- [ ] Service action `createTenant` (§6.2): authz, idempotency, outbox `registry.tenant.created`
- [ ] Internal route + gateway controller + typed client; error mapping
- [ ] Tests: unit …, integration …, E2E `FR-TEN-01 …`
  - Slice 2a, 2026-11-23 ([spec](docs/specs/…)): verified locally (unit 24, integration 13). Clarification: … Open: dev run.

#### Workstream: Cross-cutting name (traces to NFR-xx / FR-yy)
- [ ] …

**Phase N exit evidence:** what the evidence file must contain (commands, demos, screenshots).
**Phase note:** status, slices, carry-overs, open 🛑 MANUAL steps.
```

**Rules for the plan**:
- **One FR parent, many specs.** Every checklist item traces to an FR (`#### FR-…` heading) or to a `#### Workstream:` that names the NFRs or FRs it serves. Each item names a concrete artifact (migration, action, route, event, consumer, manifest, secret, test, evidence). No generic "hardening" or "wiring" items.
- **Gateway and service work are separate items.** Handlers, auth context and typed clients belong to the gateway. Domain, repositories, transactions and outbox belong to the owning service.
- **Phases split into slices** (R2) (`8a`, `8b`, `17c2b`, …). A slice is a vertical piece that delivers an FR group end to end and can be verified alone. Each slice gets its own evidence file (`phase-08a.md`). Prefer slices that unblock others first: shared kits, contracts, the owner of a dependency.
- **Progress notes go under the item they prove** (R2), as indented sub-bullets: slice, date, spec link, what was verified and where (local / CI pipeline number / dev), dated `Clarification:` and `Owner decision:` notes, and an explicit `Open:` list. An item is ticked `[x]` only when everything it says is proven; otherwise it stays open and names the missing part.
- **Carry-overs are explicit** (R2): "Carried from Phase 8: …" in the receiving phase, "carried to Phase 17" in the ledger. Nothing silently disappears.
- **🛑 MANUAL (MB-xx) markers** (R2) on every item that needs credentials or access the agent never holds, linked to the register.
- Startup, infrastructure, secrets, CI/CD, observability, backup and restore, and rollback are **explicit phases or workstreams**, never implicit.

**Standard phase sequence** (R2; contracts and kits move before any feature):
- **Phase 0 — Scaffold & Toolchain**: workspaces, Makefile, linters with strict configs, guardrail scripts with self-tests (layer boundaries, immutable migrations, resource budget, image layer size), secret-scan pre-commit hook, local infra in compose with isolation probes, `.env.example` + generator, CI skeleton, governance constructs, exact versions pinned after checking current releases.
- **Phase 1 — Contracts, Platform Kits & Data Foundations**: envelope, topology, AsyncAPI, public and internal OpenAPI, code generation with a drift gate, the generated `ServiceAction` check; one platform kit per language (config, logging, telemetry, HTTP client with breaker, JWT verifier, health, graceful shutdown, idempotency, outbox, consumer kit) with integration tests; baseline migrations per schema and a migration test that asserts grants and RLS; every runtime boots with `/readyz`.
- **Phase 2…N — Feature phases**, one per domain, ordered so that the first **MVP vertical slice** (one full user journey with an exit demo) lands early.
- **Infrastructure / IaC & Secrets phase** and **CI/CD & DevSecOps Gates phase**, as soon as the MVP slice works, so later phases deploy continuously.
- **Gateway completion & hardening**: full OpenAPI with examples, fuzzing, headers, CORS, rate limits, idempotency on every mutation, the controller lint rule.
- **Observability, synthetic monitoring & chaos.**
- **Frontend** (one item per `FR-FE-*`), after the API it depends on.
- **Launch readiness**: the profile's final phase, e.g. production launch and runbook handover (product, internal tool), release and publishing (library), pilot onboarding (MVP), or demo and evidence pack (portfolio).

---

### Section 12 — Project Rules & AI-IDE Guidelines

State at the top: `CLAUDE.md`, `AGENTS.md`, skills and steering restate these rules; if they disagree, this section wins.

**Required rules**:
1. **Gateway/Service Separation**: one named external entrypoint; gateway code only parses, validates shape, authenticates, calls typed clients and maps.
2. **Service Layer Supremacy**: handlers and consumers parse input, call **one** service action, and return or ack.
3. **Dispatch Layer = gateways/adapters only.**
4. **Orchestration belongs to service modules** (use cases; cross-service sagas in an orchestrator service).
5. **No direct DB access outside the owning service's `src/db/`**, verbatim: *worker applications and other dispatch adapters must not instantiate DB clients or use connection strings directly; they call service APIs/contracts.* No service touches another's schema, collection, keyspace or bucket prefix.
6. **No secrets in code**: synthetic secret-shaped fixtures live only in an allowlisted path, or are assembled at runtime.
7. **Strict typing** in every language (no `any`, no raw types, `mypy --strict`).
8. **Error handling**: typed errors with stable codes; consumer outcomes are always ack, retry or DLQ.
9. **Idempotency**: uniqueness enforced in the database; every consumer safe under redelivery and replay.
10. **Test coverage**: unit tests for every service function, integration tests for every repository against a real database, and at least one acceptance test per FR **named with its FR id**.
11. **Migration discipline**: never edit a versioned migration (enforced by hook and CI); expand/contract only. State the rule for repeatable migrations explicitly.
12. **Environment parity**: same images, migrations and code paths; differences are configuration only. Prod only receives digests verified in dev.
13. **Contracts first** (R2): change the contract, regenerate, then implement; never hand-edit `generated/`; breaking changes need an ADR.
14. **Envelope & messaging rules** (R2), if applicable.
15. **Spec change protocol** (R2): if implementation needs something undefined, amend `PROJECT.md` (and add an ADR if architectural) in the same change, bump "Last updated", and add a `CHANGELOG.md` `Docs` entry.
16. **Evidence honesty** (R2): never mark anything beyond what evidence proves; say "not verified".
17. **Platform rules** (R2), copied from the deployment context (ingress class, CI system, image references by digest, namespaces, requests and limits, no privileged containers).
18. **AI guardrails**: what assistants must NOT do (new patterns, logic in adapters, framework imports in domain code, edits to migrations, generated code or past evidence, weakening security controls to pass tests, mocking datastores in integration tests, logging secrets or PII, new dependencies without a `tech.md` row, `:latest` images, claiming completion without evidence).
19. **Manual bootstrap steps** (R2): when work depends on an MB step that is not DONE, stop; do not stub or work around it; give the operator the exact steps and what to report back (names, ids, "done", **never secret values**); verify read-only afterwards.

---

### Section 13 — Infrastructure Cost Estimates

Two tables (deployed now, target scale) with a monthly cost per service and a total, plus a note on what drives cost at rest vs. under load, the budget or cost ceiling the project must stay under, and the cost alerts. For self-hosted targets, give the hardware and power reality and the scale-to-zero commands for non-prod. For a library or CLI with no hosting, give CI and distribution costs, or state that the section does not apply.

---

### Section 14 — Testing Plan

- **14.1 Unit**: service and domain in isolation; property and table tests for deterministic rules.
- **14.2 Integration**: real datastores and broker through Testcontainers; happy and error paths per domain. State how they run in CI (e.g. kubedock when CI has no Docker daemon).
- **14.3 E2E**: HTTP-level against the running stack, covering every journey, with names that include FR ids.
- **14.4 Specialized suites** (R2): security (authz matrix, cross-tenant, adversarial input), contract fuzzing, load, chaos, accessibility, evaluation harness for ML (golden dataset, baseline, blocking gate).
- **14.5 Test Data Strategy**: deterministic seeds and synthetic data, and how tokens and fixtures are built (per test, never at import time).
- **14.6 CI Test Execution**: which suites run in which job and stage, which are blocking, and which run only on dev.

---

### Appendix A — Source Reconciliation & Template Adaptations (R2)

A table `# | Source statement | Decision in this document | Why` recording every place where `PROJECT.md` departs from the concept brief or from this guide (platform swaps, logic moved out of a gateway, renamed topology, added states). Number rows (`A1`, `A2`, …) and keep the numbers stable. Follow it with **Open decisions**: each one names the phase that needs it and the ADR that will settle it, and is updated when decided.

### Appendix B — Glossary (R2)

Domain and architecture terms (envelope, elevate-only, outbox, saga, evidence pack, replay generation, …).

---

## CLAUDE.md — Structure Guide

`CLAUDE.md` is short, direct and opinionated. It is the first file Claude Code reads, and it answers: "What is this project, where is each thing decided, how do I run it, and what rules do I follow?"

### Required sections

1. **Project Summary** (3–5 sentences): what, domain, stack in one line, and **"`PROJECT.md` is the single source of truth: when something isn't specified, propose an amendment, don't invent it."**
2. **Quick Start**: the exact `make` commands, in order.
3. **Where Things Are Decided** (R2): a `Need | Look in` table that maps each kind of question to a `PROJECT.md` section, ADRs, the manual-step register, steering, or specs. This table saves sessions the most reading.
4. **Architecture Rules**: the non-negotiables (named gateway; transport-only adapters; logic, repositories, transactions and outbox in services; no datastore clients in gateway or workers; envelope and outbox; contracts first; project-specific invariants such as elevate-only).
5. **Key Commands**: build, test (unit, integration, e2e, and the `-brief` variants), lint, typecheck, contracts, migrate, eval, images, plus the branch and deploy rules in two lines.
6. **File Conventions**: the exact path pattern per layer and language, migrations, tests, manifests and CI scripts.
7. **Workflow for Any Change** (R2): (1) find the FR ids and phase; no FR → stop or amend · (2) spec + contracts first · (3) implement with tests, new migrations only · (4) run the checks and claim no more than you ran · (5) update the checklist, ledger, changelog and evidence; when the slice is done and all tests pass, commit and push per the standing authorization · (6) architectural decision → ADR + amendment · (7) open 🛑 MANUAL step → stop and direct the operator.
8. **DO NOT**: the list from §12 rule 18, plus the gateway naming rule.
9. **Environment Notes**: local, dev, prod (hosts, namespaces, what may run where), the secrets model ("never ask for, print or store a secret value"), platform limits (e.g. the edge body cap).
10. **Model Routing** (R2): `Work | Model | Why`. Opus for architecture, ADRs, amendments, security-critical code and hard debugging; Sonnet for spec-driven implementation, tests, manifests and refactors; Haiku for mechanical tracing and ledger updates; a local LLM for condensing large logs and diffs (never for security, contracts, migrations, decisions or evidence). Give subagent defaults, and "never downgrade the model for security review or `PROJECT.md` changes".
11. **Skills & Agents** (R2): one line per skill group and the review agents, plus a pointer to the session trail.

Keep `CLAUDE.md` under about 150 lines. It links to details and does not repeat them.

---

## AI Governance & Consistency Constructs

`PROJECT.md` defines *what*, and `CLAUDE.md` primes each session. Neither enforces anything alone. Scaffold all the constructs below in the same pass as `PROJECT.md`. Each one restates or operationalizes `PROJECT.md`, none adds decisions, and when they disagree, `PROJECT.md` wins.

### Required constructs

| Construct | Location | Purpose & minimum content |
|---|---|---|
| **Cross-agent primer** | `AGENTS.md` | The same rules for non-Claude agents: points to `PROJECT.md` (binding) and `CLAUDE.md`, summarizes the §12 non-negotiables, and gives a definition-of-done checklist. Skills are plain Markdown, so any agent can use them. |
| **Changelog** | `CHANGELOG.md` | Keep a Changelog + SemVer. Every change adds an `[Unreleased]` line citing FR/NFR ids and phase. Categories include `Docs` (amendments) and `Status` (links to evidence). A number reported wrong is corrected in the next commit. |
| **Steering docs** | `docs/steering/` | Short, always-on, project-specific. `product.md`: problem, personas, principles, non-goals, success criteria. `tech.md`: pinned-versions table verified against the registries with the date, release-age policy, license policy, dependency log (date, package, version, purpose, license, phase). `structure.md`: a "where does this code go?" table with columns location, may import, must NOT import, plus naming rules. `quality.md`: definition of done, error classification, review checklist, status vocabulary. |
| **ADRs** | `docs/adr/` | `0000-template.md` (Status, Date, Deciders, **PROJECT.md sections affected**, Related FR/NFR, Context, Decision, Options considered, Consequences, Verification), an index `README.md` with status, and one ADR per decision already made. Open decisions are `Proposed`. An ADR takes effect only when `PROJECT.md` is amended in the same change. (R2) Refinements are **dated addenda** in the existing ADR; a reversal is a superseding ADR. |
| **Spec templates** | `docs/specs/` | See [Spec-driven development](#spec-driven-development-workflow-r2). |
| **Evidence templates** | `docs/evidence/` | `README.md` + `_template.md`: SHA, date (UTC), environment, pipeline, verified by, resulting status, FR coverage table, Runtime Completion Gate checklist, real command output, endpoints and messages exercised, **defects found and fixed**, known gaps. Never fabricated; append-only once verified. (R2) Also: per-slice files, a clean-state run, release evidence `release-vX.Y.Z.md`, third-party library reviews, triage records. |
| **Manual-step register** (R2) | `docs/runbooks/manual-bootstrap.md` | The single list of steps that need credentials the repo and agent never hold (cluster-admin, secret-manager admin, DNS/CDN, CI owner, node sudo). A **stop-and-direct protocol** at the top; a status table `ID | Step | Blocks | Owner | Status` (OPEN / PARTIAL / DONE with date and how it was verified); then one section per step with what it applies, what to report back, and the read-only **Verify** commands. Numbers are never reused; take the next free one. |
| **Operational runbooks** (R2) | `docs/runbooks/` | One per recurring operation: DLQ triage, replay, key rotation, secrets-manager layout, restore. |
| **Role skills** | `.claude/skills/<role>/SKILL.md` | One per discipline (minimum: systems architect, principal engineer, DevSecOps, database admin, cybersecurity, QA/test; add messaging, ML/AI, data, SRE/observability, platform/Kubernetes, frontend as the stack needs). Frontmatter `name` + a `description` stating **when to use it**. The body is a project-specific checklist that cites `PROJECT.md` sections. |
| **Workflow skills** | `.claude/skills/<verb>/SKILL.md` | Slash commands with `$ARGUMENTS`: `/implement-fr`, `/write-spec`, `/phase-exit-evidence`, `/new-adr`, `/amend-project`. |
| **Product & execution skills** (R2) | `.claude/skills/` | They let the agent decide without asking. See [Autonomous execution model](#autonomous-execution-model-r2). `product-manager` (a numbered **value hierarchy** that breaks ties, decision rules for gaps, defaults, visible states, errors and scope, and the one-line `Product decision:` record format) · `end-user-personas` (persona → jobs → role in §1.4, what each needs from defaults, errors and views) · `project-manager` (deterministic "what next" order, slicing, definition of done for a slice, commit and push policy, test-failure and bug procedure, pipeline etiquette, stop conditions, status-report format) · `decision-protocol` (authority order, outcome classes, when to ask, where to record). |
| **Triage skill** (R2) | `.claude/skills/ci-triage/` | Read commands for the pipeline (a read-only CLI in `scripts/ciops/`), the order of checks, the rule **"no fix without a measurement"**, a growing **known-causes table** (`Symptom | Cause | Where fixed`), local toolchain traps, and pre-push checks. Each new cause is added when found. |
| **Efficiency skill** (optional, R2) | `.claude/skills/local-llm-offload/` + `docs/steering/local-llm.md` | Routes condensing of large logs, diffs and files, and routine drafts, to a local model. Exit-code contract (0 ok, 2 refused, 3 unavailable → do it in Claude), a never-route list, and the verification duty (a summary is a lead, not evidence). `make test-*-brief` targets run suites, keep the full log on disk, and print only the exit code, the log path and a triage. |
| **Review agents** | `.claude/agents/*.md` | Read-only subagents with a `model:` in the frontmatter (R2): `architecture-reviewer` (sonnet), `security-reviewer` (opus), `spec-tracer` (haiku; FR → spec → code → tests → evidence; claimed vs. evidence-supported status; overclaims). Each one reports findings with section references and a verdict. |
| **Guard hook** | `.claude/hooks/guard-files.sh` + `PreToolUse` on `Edit\|Write\|MultiEdit\|NotebookEdit` | Blocks (exit 2, with a message that names the alternative) edits to **committed** migrations (checked against `HEAD`), to generated contract code, and to secret-bearing files (`.env*` except `.env.example`, keys). Pipe-test it with sample payloads. |
| **Session recorder hook** | `.claude/hooks/session_log.py` + `SessionStart`, `UserPromptSubmit`, `Stop`, `PreCompact`, `PostCompact`, `SessionEnd` | A per-session trail in `docs/sessions/` (Markdown + JSONL + `INDEX.md`). Masks secret patterns, never blocks, logs its own errors to a gitignored file. The README states: the logs record *what was discussed*; decisions still have to land in `PROJECT.md`. |
| **Permission guardrails** | `.claude/settings.json` | `deny`: reads of `.env*`, destructive commands (namespace deletion, force push). `allow`: only narrow, read-only or offload helpers. |
| **CI guardrail scripts** (R2) | `ci/check-*.sh` + `ci/tests/run.sh` | Mechanical enforcement of the rules: layer boundaries (no datastore imports in gateway or workers, no framework imports in service or domain code, no `*.service.ts` in the gateway, one service call per controller method), immutable migrations, resource budget, image layer size, SAST report gate. Each one has **self-tests with fixtures**, and they run in `make lint` and CI. Language-level architecture tests complement them (ArchUnit, dependency-cruiser, import-linter). |
| **Local pre-push gate** (R2) | `ci/prepush.sh` / `make prepush` | Runs locally the CI gates that have failed pipelines on new code (SAST analyzer with the same pinned image, custom rules, manifest lint). An expensive pipeline should never be the first place a lint-class failure shows up. |
| **Secret-scan pre-commit** (R2) | `.githooks/pre-commit` + `.gitleaks.toml` (enabled by `make bootstrap`) | Allowlists only `tests/fixtures/secrets-synthetic/`. |
| **Merge request template** | `.gitlab/merge_request_templates/Default.md` or `.github/pull_request_template.md` | Traceability (FR/NFR, phase, spec, ADR), a checklist mirroring `quality.md`, and a "verification performed" block for commands actually run. |
| **Repo hygiene** | `README.md`, `.gitignore` | README links every governance document and states status honestly. `.gitignore` covers secrets, local Claude settings, build outputs, recorder error logs and tool caches. |

### Platform adaptation & source reconciliation
- The section defaults assume AWS (Lambda, SQS, RDS, Terraform) and GitHub Actions. When the inputs name another target (Kubernetes, self-hosted GitLab, a homelab cluster), **adapt the sections, don't force AWS**. Keep each section's intent, and keep AWS as a reference production mapping (§5.8) if it is useful.
- Read every input document before writing. Platform hard requirements (ingress, CI system, registry, secrets model, resource limits, node roles) are binding.
- Where the source brief conflicts with this guide's architecture rules (e.g. business logic or datastore access in a gateway), follow this guide and record the decision in Appendix A.

### Rules for these constructs
1. **No new decisions.** Skills, steering, agents and templates restate `PROJECT.md`. A rule that exists only in a skill is a defect. (Exception: process knowledge, such as known CI causes and toolchain traps, lives in the triage skill, because it describes the environment, not the product.)
2. **Cite, don't copy.** Reference section numbers and keep restated rules short.
3. **Project-specific.** Real paths, services, queues, tables, hosts and tools. No generic advice.
4. **Verified, not assumed.** Pipe-test hooks, validate settings JSON, self-test CI guards, and record what wasn't testable.
5. **Kept in sync.** Every `PROJECT.md` amendment updates the affected constructs in the same change (`/amend-project` lists them), and every change is logged in `CHANGELOG.md`.

---

## Spec-Driven Development Workflow (R2)

This is how one requirement goes from `PROJECT.md` to verified code. It is what `/write-spec`, `/implement-fr` and `/phase-exit-evidence` encode.

### The chain

```
PROJECT.md §2 FR  ──►  §11 #### block  ──►  docs/specs/FR-…md  ──►  packages/contracts (make contracts)
   ──►  migration (new file)  ──►  domain (pure)  ──►  repository  ──►  service / use case
   ──►  internal adapters (route, consumer)  ──►  gateway controller + typed client
   ──►  tests named with the FR id (unit → integration → E2E)  ──►  evidence file
   ──►  §11 ticks + ledger + CHANGELOG
```

### Specs
- **File name**: `FR-{DOMAIN}-{NN}[-{NN}…]-{kebab-title}.md`, grouped exactly as the §11 `####` heading groups them. Cross-cutting workstreams with no single FR get a named spec (`gateway-hardening.md`, `phase-09a-k8s-manifests.md`) that lists the FRs and NFRs it serves.
- **Template sections**: header table (phase, owner runtimes, status, NFRs, ADRs) · 1 Requirement (verbatim) · 2 Behavior (happy path step by step, plus alternate and forbidden paths: validation, role × tenant, duplicate or idempotent, conflict, dependency failure, replay) · 3 Data & migrations (tables, indexes, new file names, RLS and grants) · 4 Contracts (actions, operationIds, routes, error codes, events with schema paths) · 5 Layer placement (a table of piece → file) · 6 Security & observability · 7 Test plan (level, test name with FR id, what it proves) · 8 Runtime acceptance (commands and expected output) · Open questions.
- **A spec cannot add scope.** Anything `PROJECT.md` doesn't answer goes under "Open questions" and becomes an amendment.
- **Specs are living records.** As slices land, append dated slice sections, `Clarification:` and `Product decision:` lines, and the verified status. The spec and its §11 items move together.

### Amendments: classify, then act
| Class | Example | Action |
|---|---|---|
| **Clarification** | implied but unstated behavior; a migration number already taken; a field type that can't hold the real value | Do it, update `PROJECT.md` in the same change, add a "Last updated" entry and a `CHANGELOG` `Docs` line, and note `Clarification:` in the spec |
| **Small amendment** | an optional contract field; an env var that follows an existing pattern; a new CronJob for an existing FR | `/amend-project`, contracts first, propagate to every affected section |
| **Architectural** | a new runtime, queue family, table family, trust boundary, dependency class or breaking contract | `/new-adr` + amendment. Proceed without asking only if exactly one option fits `PROJECT.md`, the ADRs and the value hierarchy |

`/amend-project` keeps a propagation checklist (entities, rules, FRs, NFRs, flows, workloads, queues, principals, tree, actions, envelope, catalog, DDL, routes, errors, env vars, §11, §12, §14, Appendix A, contracts, steering, specs). It ends with a grep for stale references and a check that every §2 FR still appears in §11.

### Verification ladder
`unit → integration (real dependencies) → compose E2E (clean state) → CI pipeline → deployed dev → promoted prod`. Each rung maps to a status in §11.0. Evidence records which rung was reached, with the commit SHA and the pipeline number. A local summary, a CI "green" without the job's output, or a unit run is never runtime evidence.

---

## Autonomous Execution Model (R2)

Long-running AI execution worked best when every recurring question had a written, deterministic answer. Encode these in the execution skills and in `PROJECT.md` §11.0 and §9.8, and record owner preferences as they come up.

### What to work on next (fixed order)
1. Unfinished work in the current slice (failing tests, started items, missing evidence).
2. Open items of the current phase in checklist order, respecting the dependency order contracts → migrations → domain → service → adapters → gateway → tests → evidence.
3. Carry-overs assigned to this phase.
4. The next phase. Never skip a phase, and never start one whose prerequisite gate item is open unless the plan allows it.

### Decision authority order
`PROJECT.md` → accepted ADRs → contracts (wire truth) → steering, `CLAUDE.md`, role skills → existing specs and established code patterns → product value hierarchy and personas → the safest conventional default (deny by default, idempotent, fail closed). Stop at the first source that settles the question, then **record** the decision where the next session will find it.

### Stop for the owner only when
- a 🛑 MANUAL step is not DONE (give the exact steps; ask for names, ids or "done", never secrets);
- a permission denial blocks a needed action (hand over the exact command, never work around it);
- two options differ **materially** in user value or risk and nothing breaks the tie (ask one question, with the recommended option first, and keep working on everything else);
- the action is destructive, prod-affecting or outward-facing (prod deploys, data resets outside local, history rewrites, pushing to the release branch, tags).

### Standing authorizations (record them explicitly)
- When a slice meets its definition of done **and all tests pass**: commit with the attribution trailer, push to the integration branch on every remote, and continue without asking.
- Never commit failing tests, secrets, `.env*` files or unverified claims.
- Fix regressions now; fix small pre-existing defects in scope in the same slice (log them under `Fixed` and in the evidence file); turn defects that need new behavior into amendments or carry-overs. Never weaken an assertion or a security control to get green.

### Branching & release model
- One **integration branch** (AegisPulse: `feature/project`) carries the build-out and deploys to dev automatically.
- The **release branch** (`main`) receives only tested states, advanced by the owner (fast-forward MR), and is the only source for prod, which deploys the **same digests** dev verified (a signed promotion record).
- The agent may open a draft release-candidate MR, and never merges, pushes to `main` or tags.

### Pipeline etiquette (when CI is slow or shared)
- **One pipeline at a time**: check that none is running before pushing; batch local commits; exception: a fix for the pipeline that is failing right now.
- Verify locally first (`make lint typecheck test-unit`, `make prepush`, touched integration suites, manifest dry runs, CI self-tests).
- New CI jobs start as `allow_failure` and become blocking in the slice that makes them green.
- CI triage: read the failing log first, classify (regression, gate on new code, environment or load, tooling difference), capture measurements while the job runs, state the cause with its evidence or say it is not established, make one fix, and re-run the same measurement. Every new cause is added to the known-causes table.

### Verification order (optional owner decision)
When the deployed environment is slow to verify, the owner can rule: "local verification gates each slice; deployed verification follows after the last phase". Phases then end at `COMPLETE (local)`, and their deployed-environment items stay listed as **open** (a dev-verification backlog), never as done.

### Secrets during sessions
- The agent never asks for, prints or stores a secret value. Owners type secrets only into their own terminal or into the secret manager.
- If one is pasted by mistake: redact it from the transcript, the session logs and the scratchpad (scan with counts only, keep JSONL valid), advise rotation, and continue.
- Gitleaks-style scanners reject realistic fake secrets in fixtures: assemble them at runtime, and never widen the allowlist.

### Session efficiency
- Run suites through `make` (it pins the toolchains), using the `-brief` variants by default: the exit code is the gate, and a failure is confirmed by re-running it narrowly.
- Condense large logs, diffs and files locally (or with a cheap model) before reading. Confirm every fact you act on with a targeted read.
- Route models per the `CLAUDE.md` table, and never downgrade for security or `PROJECT.md` work.
- Keep memory for owner preferences and non-obvious gotchas only. Everything else belongs in the repo.

---

## Generation Checklist

When scaffolding a new project from an idea:

- [ ] Put the inputs in `docs/` (concept brief, platform context, library docs) and read all of them
- [ ] Choose the project profile and record which sections are scaled down or omitted (and why) in Appendix A
- [ ] Name the project and define the core domain problem
- [ ] Header with metadata table and "Last updated" log
- [ ] §1 Overview: entities, flows, numbered deterministic rules incl. roles matrix, identity, mission
- [ ] §2 FRs: §2.0 conventions, owner per subsection, full lifecycle and failure paths, out-of-scope list
- [ ] §3 NFRs: one heading each, measurable, incl. the environment behavior matrix
- [ ] §4 Architecture: layering callout, target + deployed-now diagrams, numbered async flows, local diagram
- [ ] §5 Infrastructure: adapted to the real target; identity split incl. the service-call allowlist; reference production mapping; DNS & edge
- [ ] §6 Software design: tree, generated-and-checked `ServiceAction`, stack, envelope, topology, outbox, event catalog, error model, configuration
- [ ] §7 Data model: shared per-schema objects, schema per owner, RLS, document stores, cache keyspace, object layout
- [ ] §8 API: routes with actions and roles, error codes, examples planned for every operation
- [ ] §9 DevOps: pipeline, bootstrap with MB markers, Makefile, release and rollback, alerting, branch strategy
- [ ] §10 Local dev: generated `.env`, env vars with their readers, curl journey
- [ ] §11 Plan: §11.0 gate, vocabulary and ledger; Phase 0 scaffold; Phase 1 contracts and kits; MVP slice early; IaC and CI phases; hardening; frontend; demo; every FR as a `####` parent
- [ ] §12 Rules incl. contracts first, spec change protocol, evidence honesty, platform rules, manual-step rule
- [ ] §13 Costs · §14 Testing incl. specialized suites
- [ ] Appendix A reconciliation table + open decisions · Appendix B glossary
- [ ] `CLAUDE.md` incl. "Where things are decided", workflow, model routing; `AGENTS.md`; `CHANGELOG.md`; `README.md`
- [ ] Steering docs (`product.md`, `tech.md` with versions verified against registries, `structure.md`, `quality.md`)
- [ ] ADR template, index and one ADR per decision already made
- [ ] Spec and evidence templates with READMEs
- [ ] Manual-step register with protocol, status table and verify commands; operational runbooks
- [ ] Role, workflow, product and execution, and triage skills; review agents with models
- [ ] Guard hook and session recorder, pipe-tested; settings JSON validated; permission deny list
- [ ] CI guardrail scripts with self-tests; local pre-push gate; secret-scan pre-commit hook
- [ ] MR template and `.gitignore`
- [ ] Traceability check: every FR in §2 appears as a parent in §11, and every §11 item traces to an FR or a named workstream

---

## Quality Bar

`PROJECT.md` and its constructs are done when:

1. A developer who has never seen the project can set up local dev and run the full flow using only `PROJECT.md` and `CLAUDE.md`.
2. An AI assistant can generate any handler, service function, migration or manifest without asking clarifying questions, and when it can't, the gap is visibly an amendment, not a guess.
3. An infrastructure engineer can provision everything from §5 alone (plus the manual-step register for credentialed steps).
4. A QA engineer can write integration tests from §8 alone, and every operation has validated examples.
5. Every FR and NFR has enough lifecycle, boundary, failure, security, observability, test and runtime detail to produce executable tasks and acceptance checks.
6. Every phase covers domain, data, API, async, infrastructure, startup, UI, tests and exit evidence where applicable, and is split into independently verifiable slices.
7. Source, migrations, route shells, unit tests and infrastructure declarations are never confused with runtime-complete status. The ledger names the verification rung and the environment.
8. DevOps, IaC, secrets, startup, health, rollback, backup and restore, and recovery are implementation work with checklist items, not assumptions.
9. The completion gate and status ledger distinguish every vocabulary level, and each open item says what is missing.
10. The tree separates the named transport entrypoint from named business modules or services, with no ambiguous `api-*`/`app-*` entrypoint, and CI scripts enforce the boundary mechanically.
11. Transport code (gateway, HTTP layer, CLI, public API) contains transport concerns only; domain logic, repositories, transactions and outbox belong to the business modules or service runtimes.
12. The governance constructs exist, are project-specific, cite `PROJECT.md` instead of adding decisions, and their hooks and guards are tested.
13. Every adaptation and source conflict is recorded in Appendix A, and every amendment in the "Last updated" log.
14. An agent can run the plan for a long session without prompting except at the defined stop conditions, because "what next", "is it done", "what to decide" and "when to ask" all have written answers.
15. The project profile is stated, and every section that is shrunk or omitted for that profile has its reason recorded in Appendix A.

If any of these conditions isn't met, the document isn't done.
