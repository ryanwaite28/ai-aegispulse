// Chaos: a scanner slower than its 10 s call budget (PROJECT.md §11 Phase 18, NFR-10, FR-CLS-03/FR-CLS-06). toxiproxy
// delays every scanner answer by 12 s. The events must not wait for it: each is archived with its rule severity, the
// circuit breaker opens and the remaining scans are deferred at once, and nothing is dead-lettered. When the scanner is
// fast again, the pending-scan sweep (every 15 min in a cluster, run here by hand) heals every event exactly once.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  archived,
  assertExactlyOnce,
  batchWithFaults,
  healScanner,
  job,
  localOnly,
  logs,
  settled,
  sleep,
  slowScanner,
  source,
  until,
  world,
} from "./support.js";

const COUNT = Number(process.env["CHAOS_BATCH"] ?? 60);
/** The sweep leaves requests younger than 2 min alone: they may still be on their way through the queue. */
const SWEEP_MIN_AGE_MS = 120_000;

describe("chaos: scanner latency (NFR-10, FR-CLS-06)", () => {
  it(`FR-CLS-06 ${String(COUNT)} webhooks with a 12 s scanner: never blocked, breaker opens, the sweep heals`, async ({
    annotate,
  }) => {
    localOnly();
    const w = await world();
    const s = await source(w, "scanner");
    await slowScanner(12_000);
    const t0 = new Date();
    const correlationId = `corr-${randomUUID()}`;
    const { accepted } = await batchWithFaults(s, correlationId, COUNT, 5, []);
    const sentMs = Date.now() - t0.getTime();

    await until("the archive", 30_000, async () => (await archived(w, correlationId)).length === COUNT);
    const archivedMs = Date.now() - t0.getTime();
    const waiting = await archived(w, correlationId);
    expect(new Set(waiting.map((e) => e["status"]))).toEqual(new Set(["RULE_SCANNED"]));
    expect(
      waiting.map((e) => (e["classification"] as Record<string, unknown>)["final_severity"]),
      "the rule severity stands while the scan is pending",
    ).toEqual(waiting.map(() => "MEDIUM"));

    // Every scan is given up without waiting out its retries one by one: that is the breaker's work.
    const ids = new Set(waiting.map((e) => String(e["eventId"])));
    const deferred = async (): Promise<Record<string, unknown>[]> =>
      (await logs("events", t0)).filter((l) => l["msg"] === "event.ai_scan.deferred" && ids.has(String(l["eventId"])));
    await until("every scan deferred", 240_000, async () => {
      return new Set((await deferred()).map((l) => l["eventId"])).size === COUNT;
    });
    const deferredMs = Date.now() - t0.getTime();
    const byBreaker = (await deferred()).filter((l) => l["circuitOpen"] === true).length;
    expect(byBreaker, "scans deferred by an open circuit").toBeGreaterThan(COUNT / 2);

    await healScanner();
    await sleep(Math.max(0, SWEEP_MIN_AGE_MS - (Date.now() - t0.getTime() - archivedMs)) + 5_000);
    // A half-open breaker lets one call through, so the first sweep may find the circuit still open for some events.
    let sweeps = 0;
    let events: Record<string, unknown>[] = [];
    while (events.length === 0) {
      expect(sweeps, "sweeps needed").toBeLessThan(5);
      sweeps++;
      await job("events-pending-scans");
      events = await settled(w, correlationId, COUNT, 35_000).catch(() => []);
    }
    await assertExactlyOnce(w, events, accepted);
    await annotate(
      `${String(COUNT)} accepted in ${String(sentMs)} ms, archived by ${String(archivedMs)} ms, all scans deferred by ${String(deferredMs)} ms (${String(byBreaker)} by the open circuit); healed by ${String(sweeps)} sweep(s)`,
    );
  }, 900_000);
});
