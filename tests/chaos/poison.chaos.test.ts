// Chaos: poison between good events (PROJECT.md §11 Phase 18, NFR-02; FR-MSG-02). Messages that can never be processed
// are published straight to the ingress exchange while webhooks flow. Only the poison may be dead-lettered, at once
// (no retries), and every webhook is still archived exactly once.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { call, type World } from "../e2e/support/world.js";
import {
  assertExactlyOnce,
  batchWithFaults,
  inContainer,
  localOnly,
  settled,
  source,
  uniqueId,
  until,
  world,
} from "./support.js";

const COUNT = Number(process.env["CHAOS_BATCH"] ?? 100);

/** Publishes with the broker's own admin account, inside its container (the password stays there). */
const publish = (body: string): Promise<string> =>
  inContainer(
    "rabbitmq",
    "sh",
    "-c",
    'rabbitmqadmin --non-interactive -u "$RABBITMQ_DEFAULT_USER" -p "$RABBITMQ_DEFAULT_PASS" -V aegispulse-local publish message -e aegispulse.ingress -k external.market.alert -m "$1"',
    "publish",
    body,
  );

interface DeadLetter {
  readonly id: string;
  readonly queue: string;
  readonly errorCode: string;
  readonly retryCount: number;
}

async function deadLetters(w: World, from: Date): Promise<DeadLetter[]> {
  const all: DeadLetter[] = [];
  let cursor: string | undefined;
  do {
    const next = cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`;
    const r = await call("GET", `/v1/ops/dead-letters?limit=100&from=${from.toISOString()}${next}`, { token: w.pa });
    expect(r.status).toBe(200);
    all.push(...((r.body.data ?? []) as unknown as DeadLetter[]));
    cursor = r.body.meta?.nextCursor;
  } while (cursor !== undefined && cursor !== null);
  return all;
}

describe("chaos: poison messages (NFR-02, FR-MSG-02)", () => {
  it(`NFR-02 ${String(COUNT)} webhooks with poison in between: only the poison is dead-lettered`, async ({
    annotate,
  }) => {
    localOnly();
    const w = await world();
    const s = await source(w, "poison");
    const correlationId = `corr-${randomUUID()}`;
    const marks = ["text", "object", "schema"].map(uniqueId);
    const poison = [
      `not json ${String(marks[0])}`,
      JSON.stringify({ mark: marks[1] }),
      JSON.stringify({ eventId: randomUUID(), eventType: "external.market.alert", tenantId: w.a.id, mark: marks[2] }),
    ];
    const t0 = new Date();
    const [{ accepted }] = await Promise.all([
      batchWithFaults(s, correlationId, COUNT, 5, []),
      (async () => {
        for (const body of poison) await publish(body);
      })(),
    ]);
    const events = await settled(w, correlationId, COUNT);
    await assertExactlyOnce(w, events, accepted);

    const found = async (): Promise<{ mark: string | undefined; letter: DeadLetter }[]> =>
      Promise.all(
        (await deadLetters(w, t0)).map(async (letter) => {
          const full = await call("GET", `/v1/ops/dead-letters/${letter.id}`, { token: w.pa });
          expect(full.status).toBe(200);
          const text = JSON.stringify(full.body.data);
          return { mark: marks.find((m) => text.includes(m)), letter };
        }),
      );
    await until("the poison in the registry", 60_000, async () => {
      return new Set((await found()).map((f) => f.mark).filter((m) => m !== undefined)).size === poison.length;
    });
    const letters = await found();
    expect(
      letters.filter((f) => f.mark === undefined).map((f) => f.letter),
      "dead letters that were not injected",
    ).toEqual([]);
    expect(new Set(letters.map((f) => f.letter.errorCode))).toEqual(new Set(["ENVELOPE_INVALID"]));
    expect(new Set(letters.map((f) => f.letter.retryCount)), "poison is not retried").toEqual(new Set([0]));
    const queues = [...new Set(letters.map((f) => f.letter.queue))].sort();
    await annotate(
      `${String(COUNT)} webhooks archived; ${String(poison.length)} poison messages gave ${String(letters.length)} dead letters (${queues.join(", ")})`,
    );
  }, 600_000);
});
