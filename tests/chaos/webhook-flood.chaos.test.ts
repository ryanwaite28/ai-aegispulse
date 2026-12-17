// Chaos: duplicate webhook flood (PROJECT.md §11 Phase 18, NFR-02, FR-WHK-02/03). 1,000 byte-identical deliveries
// (same delivery id, timestamp and signature) and 1,000 re-sends of one externalId under fresh delivery ids, all
// concurrently. Each flood must archive exactly one event: the nonce/unique (source, delivery id) refuses the
// identical ones (409 WEBHOOK_REPLAY_DETECTED), the externalId dedup answers duplicate:true for the re-sends.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  alert,
  assertExactlyOnce,
  delivery,
  localOnly,
  pool,
  send,
  settled,
  source,
  uniqueId,
  world,
  type Answer,
} from "./support.js";

const FLOOD = Number(process.env["CHAOS_FLOOD"] ?? 1000);
const WIDTH = 50;

function tally(answers: readonly Answer[]): Record<string, number> {
  return answers.reduce<Record<string, number>>((acc, a) => {
    const k = a.status === 202 ? `202 duplicate:${String(a.duplicate)}` : `${String(a.status)} ${a.code ?? ""}`;
    acc[k] = (acc[k] ?? 0) + 1;
    return acc;
  }, {});
}

describe("chaos: duplicate webhook flood (NFR-02)", () => {
  it(`NFR-02 ${String(FLOOD)} identical deliveries: one accepted, the rest 409 REPLAY_DETECTED, one event archived`, async () => {
    localOnly();
    const w = await world();
    const s = await source(w, "identical");
    const correlationId = `corr-${randomUUID()}`;
    const externalId = uniqueId("identical");
    const d = delivery(s, alert(externalId), correlationId);
    const answers = await pool(
      Array.from({ length: FLOOD }, () => () => send(s, d)),
      WIDTH,
    );
    expect(tally(answers)).toEqual({ "202 duplicate:false": 1, "409 WEBHOOK_REPLAY_DETECTED": FLOOD - 1 });
    const events = await settled(w, correlationId, 1);
    await assertExactlyOnce(w, events, [externalId]);
  }, 600_000);

  it(`NFR-02 ${String(FLOOD)} re-sends of one externalId under fresh delivery ids: one new, the rest duplicate:true, one event archived`, async () => {
    localOnly();
    const w = await world();
    const s = await source(w, "resend");
    const correlationId = `corr-${randomUUID()}`;
    const body = alert(uniqueId("resend"));
    const answers = await pool(
      Array.from({ length: FLOOD }, () => () => send(s, delivery(s, body, correlationId))),
      WIDTH,
    );
    expect(tally(answers)).toEqual({ "202 duplicate:false": 1, "202 duplicate:true": FLOOD - 1 });
    const ids = new Set(answers.map((a) => a.eventId).filter((id) => id !== undefined));
    expect(ids.size, "every 202 names the same event (or none)").toBeLessThanOrEqual(1);
    const events = await settled(w, correlationId, 1);
    await assertExactlyOnce(w, events, [String(body["externalId"])]);
  }, 600_000);
});
