// Chaos: consumer restarts mid-batch (PROJECT.md §11 Phase 18, NFR-02/NFR-10). 300 distinct webhooks while the
// archive/classification consumers (events), the saga (orchestrator), the scanner and data-intel restart, then the
// receiver and its outbox relay (ingestion). Unacked messages are redelivered and the outbox resumes: every accepted
// delivery ends archived and CLASSIFIED exactly once, with no repeated transition and no dead letter.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { assertExactlyOnce, batchWithFaults, localOnly, settled, source, world } from "./support.js";

const COUNT = Number(process.env["CHAOS_BATCH"] ?? 300);

describe("chaos: consumer restarts mid-batch (NFR-02, NFR-10)", () => {
  it(`NFR-02 ${String(COUNT)} webhooks across consumer and relay restarts: zero lost, zero duplicated`, async ({
    annotate,
  }) => {
    localOnly();
    const w = await world();
    const s = await source(w, "restart");
    const correlationId = `corr-${randomUUID()}`;
    const { accepted, retried, timeline } = await batchWithFaults(s, correlationId, COUNT, 5, [
      { after: Math.floor(COUNT / 4), services: ["events", "orchestrator", "sensitivity-scanner", "data-intel"] },
      { after: Math.floor(COUNT / 2), services: ["ingestion"] },
    ]);
    expect(accepted).toHaveLength(COUNT);
    const events = await settled(w, correlationId, COUNT, 420_000);
    await assertExactlyOnce(w, events, accepted);
    await annotate(`${String(COUNT)} accepted (${String(retried)} sent again after a refusal); ${timeline.join("; ")}`);
  }, 900_000);
});
