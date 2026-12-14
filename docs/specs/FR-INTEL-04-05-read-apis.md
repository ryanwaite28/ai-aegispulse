# Spec — FR-INTEL-04 / FR-INTEL-05 — Precision and intel read APIs

| | |
|---|---|
| Phase | 16 — Data Intelligence & Evaluation (`PROJECT.md` §11); slice 16d (`/v1/intel/eval-runs` with 16e) |
| Owner runtime(s) | `services/data-intel` (read actions), `gateway/nest-http` (`IntelController`, `DataIntelClient`), `packages/py-platform` (`tenant_access`) |
| Status | RUNTIME-VERIFIED on the compose stack (2026-12-14): 7 unit tests (incl. the tenant rule over HTTP with signed tokens), 4 kit tests, 2 integration tests against PostgreSQL, 3 gateway route tests, 2 E2E tests through the gateway |
| Related | FR-INTEL-01..03 (facts, rollups, drift), FR-CASE-06 (dispositions), FR-AUTH-06 / §6.2 (tenant scoping) |

## 1. Requirement (verbatim from PROJECT.md §2)
> - **FR-INTEL-04**: Closed loop: dispositions compute precision = TP/(TP+FP) per `modelVersion`, `ruleVersion`, `policyVersion`, case type, rolling 30 d; exposed via `GET /v1/intel/precision`.
> - **FR-INTEL-05**: Read APIs: `GET /v1/intel/summary`, `/drift`, `/disagreement`, `/latency`, `/precision`, `/eval-runs` (`ANALYST`+, tenant-scoped; `PLATFORM_ADMIN` cross-tenant).

## 2. Behavior
- **Access (§6.2):** the gateway checks the contract roles (ANALYST, TENANT_ADMIN, PLATFORM_ADMIN) and forwards the token and X-Aegis-Tenant; data-intel applies `tenant_access`, the same rule as the TS kit and the registry: tenant roles read their own tenant; PLATFORM_ADMIN must name a tenant (X-Aegis-Tenant or the `tenantId` query field; both must match → otherwise 422), the platform tenant → 404; anyone else naming a tenant → 403. Every query then runs in that tenant's transaction under RLS. "Cross-tenant" = PLATFORM_ADMIN may read any one tenant (decision: no all-tenant aggregate, which would need a new definer function).
- **Windows:** `from`/`to` optional; `to` defaults to now, `from` to 7 days before (summary) or 30 days (drift, disagreement, latency); `from < to`, at most 366 days (422 otherwise).
- **`/summary`:** classified events first finalized in the window with their latest severity (an override wins): count, HIGH+, CRITICAL; risk evaluations: count and mean score; cases opened. Computed from the fact tables (the exposure rollup counts an event once per category).
- **`/drift`:** `drift_metrics` rows with `window_end` in the window, newest first, keyset paged (`limit` 1–100, default 25; `meta.nextCursor`).
- **`/disagreement`, `/latency`:** `rollup_source_reliability_daily` rows for the days in the window, newest day first then source, keyset paged.
- **`/precision` (FR-INTEL-04):** over the last 30 days (fixed; `from`/`to` are ignored), each case counts once with its **latest** TRUE_POSITIVE or FALSE_POSITIVE disposition (NEEDS_REVIEW is not a verdict); per model version, rule version, policy version and case type: TP, FP, precision = TP/(TP+FP) rounded to 4 places, null with no verdicts; `windowDays: 30`.
- **Errors:** 401 without a valid token, 403 for roles or tenant naming, 404 for the platform tenant, 422 for windows, cursors and fields.

## 3. Data & migrations
None (reads `fact_*`, `drift_metrics`, `rollup_source_reliability_daily`).

## 4. Contracts
Existing `data-intel.internal.yaml` actions and `gateway.public.yaml` routes; `IntelSummary`'s description updated to the fact-based definition. §10.4: the gateway reads `DATA_INTEL_URL` (required, no default in code).

## 5. Layer placement
| Piece | File |
|---|---|
| Domain (pure) | `services/data-intel/src/aegis_intel/domain/intel_read.py` (windows, cursors, precision) |
| Reader | `src/aegis_intel/db/intel_read.py` (`PostgresIntelReader`) |
| Service | `src/aegis_intel/service/intel_queries.py` (`IntelQueryService`) |
| HTTP adapter | `src/aegis_intel/adapters/http/intel.py` |
| Kit | `packages/py-platform/src/aegis_platform/auth.py` (`tenant_access`) |
| Gateway | `gateway/nest-http/src/clients/data-intel.client.ts`, `src/modules/intel/intel.controller.ts` |

## 8. Test plan
- Unit (`tests/unit/test_intel_read.py`): windows, cursors, precision; over HTTP with signed tokens: own tenant, VIEWER 403, analyst naming a tenant 403, PLATFORM_ADMIN without a tenant 403, platform tenant 404, mismatch 422, named tenant 200, no token 401; paging cursor; precision order.
- Kit (`packages/py-platform/tests/unit/test_auth.py`): `tenant_access` cases.
- Integration (`tests/integration/test_intel_read_integration.py`): seeded TP/FP/NEEDS_REVIEW across two versions, a re-dispositioned case, an old one and another tenant → exact precision per dimension; summary counts; drift paged over three pages.
- Gateway (`src/modules/intel.test.ts`): each route → its action with token, tenant header and query; `nextCursor` passed back; VIEWER refused before any call.
- E2E (`tests/e2e/intel.e2e.test.ts`, compose): every view 200 for ANALYST; VIEWER 403; analyst naming a tenant 403; PLATFORM_ADMIN with X-Aegis-Tenant 200 and without 403; inverted window 422.
