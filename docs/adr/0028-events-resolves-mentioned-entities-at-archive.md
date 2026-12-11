# ADR-0028: The events archive resolves mentioned entities when it stores an event

- **Status:** Accepted (2026-12-11)
- **Deciders:** agent, under the owner's standing decision to decide from PROJECT.md (2026-12-08)
- **Related:** FR-EVT-03, FR-EVT-04, FR-EVT-06, FR-ENT-03, FR-COR-01; PROJECT.md §5.7.4, §7 (`events_archive`)

## Context
`events_archive.mentionedEntityIds` is part of the archived document (§7) with an index `{tenantId, mentionedEntityIds, occurredAt}`, and two features read it: `GET /v1/events?entity=` (FR-EVT-04) and `searchEventsForEntities` (FR-EVT-06), which the CaseCorrelationSaga uses to find evidence for an escalated case (FR-COR-01). PROJECT.md names no writer of the field. Since Phase 6 the archive stores an empty list, so an entity search finds nothing and case correlation (slice 14b) could never attach evidence.

Producers send names, not ids: a market event's `mentionedEntities` and `tickers` (webhooks, connectors) and an extraction's `mentionedEntities` are strings. Turning a name into a tenant's entity id is `registry.resolveEntities` (FR-ENT-03).

## Options
1. **Events resolves when it archives** (the archive consumer calls `registry.resolveEntities` for events that carry mentions).
2. **Producers resolve before publishing** (ingestion for webhooks and connectors, doc-extraction for files) and put ids in the payload; events copies them.
3. **The ClassifiedSignalSaga resolves** (it already does, for FR-COR-02) and writes the ids back through a new events action.

## Decision
Option 1. One place resolves for every event type, so webhooks, connectors and extractions behave the same. The webhook's synchronous path (FR-WHK-02, answered with 202) gains no registry call, which option 2 would add. Option 3 needs a new write action and covers only events at HIGH or above, while correlation looks for MEDIUM and above.

## Consequences
- §5.7.4: `events` may call `registry.resolveEntities`; the registry's service-account seed and the contract's allowed callers list it. Events already calls the registry (`getTenantSettings`), so the network policy is unchanged.
- The archive consumer makes one more call per event that carries mentions (at most 50 mentions; the registry client's 1 s timeout). Events without mentions make none.
- Resolution is best effort. If it fails (registry down, timeout), the event is archived with an empty list, a warning is logged and `aegispulse_entity_resolution_failed_total` counts it. Archiving every event matters more than its entity links; such an event is not found by entity search, and a re-archive does not happen.
- The mentions sent are taken from the payload after Stage 1 redaction.
- Only matched mentions become ids; unmatched names stay in the payload as they were.
