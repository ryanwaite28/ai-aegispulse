// Chaos: MongoDB restart mid-batch (PROJECT.md §11 Phase 18, NFR-02/NFR-10). 200 distinct webhooks while the event
// archive's MongoDB is stopped for 15 s and started again (a plain restart is under a second and the driver's
// retryable writes hide it). The archive consumer cannot write, so its messages retry (1 s / 5 s / 30 s) instead of
// being acked; when Mongo is back, every accepted delivery ends archived and CLASSIFIED exactly once, none
// dead-lettered.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { assertExactlyOnce, batchWithFaults, localOnly, settled, source, world } from "./support.js";

const COUNT = Number(process.env["CHAOS_BATCH"] ?? 200);

describe("chaos: MongoDB restart mid-batch (NFR-02, NFR-10)", () => {
  it(`NFR-02 ${String(COUNT)} webhooks across a MongoDB restart: zero lost, zero duplicated`, async ({ annotate }) => {
    localOnly();
    const w = await world();
    const s = await source(w, "mongo");
    const correlationId = `corr-${randomUUID()}`;
    const { accepted, retried, timeline } = await batchWithFaults(s, correlationId, COUNT, 5, [
      { after: Math.floor(COUNT / 3), services: ["mongo"], downMs: 15_000 },
    ]);
    expect(accepted).toHaveLength(COUNT);
    const events = await settled(w, correlationId, COUNT, 420_000);
    await assertExactlyOnce(w, events, accepted);
    await annotate(`${String(COUNT)} accepted (${String(retried)} sent again after a refusal); ${timeline.join("; ")}`);
  }, 900_000);
});
