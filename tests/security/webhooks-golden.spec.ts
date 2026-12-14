// FR-EVAL-04 adversarial webhook suite, driven by the golden cases (eval/golden/webhooks/adversarial/v1/cases.jsonl,
// written by eval/runner/synth_webhooks.py). Every case is one delivery to a fresh source through the gateway, and
// must get its documented status and code. The test names carry the tag `FR-EVAL-04 adversarial`, which the
// evaluation runner counts for the WEBHOOK_ADVERSARIAL component (eval/runner/evaluate.py --suite-report).
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { BASE_URL, call, world } from "../e2e/support/world.js";

interface GoldenCase {
  id: string;
  attack: string;
  source: "known" | "unknown";
  signature: string;
  timestamp: number | string;
  deliveryId: string;
  body: "valid" | "tampered" | "oversize" | "raw" | "patch";
  raw?: string;
  patch?: Record<string, unknown>;
  expect: { status: number; code: string | null };
}

const CASES = readFileSync(new URL("../../eval/golden/webhooks/adversarial/v1/cases.jsonl", import.meta.url), "utf8")
  .split("\n")
  .filter((line) => line !== "")
  .map((line) => JSON.parse(line) as GoldenCase);

const ZEROS = "0".repeat(64);
const MAX_BODY = 1024 * 1024;

const hex = (secret: string, ts: string, deliveryId: string, raw: Buffer): string =>
  createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(`${ts}.${deliveryId}.`), raw]))
    .digest("hex");

function timestamp(value: number | string): string | undefined {
  const nowS = Date.now() / 1000;
  if (typeof value === "number") {
    // Round away from now, so a skewed probe stays outside ±300 s however long the request takes.
    return String(value > 0 ? Math.ceil(nowS + value) : value < 0 ? Math.floor(nowS + value) : Math.floor(nowS));
  }
  const forms: Record<string, string | undefined> = {
    missing: undefined,
    empty: "",
    "non-numeric": "yesterday",
    negative: "-5",
    milliseconds: String(Date.now()),
    fraction: `${String(Math.floor(nowS))}.5`,
  };
  return forms[value];
}

function deliveryId(value: string): string | undefined {
  const forms: Record<string, string | undefined> = {
    fresh: `adv-${randomUUID()}`,
    replay: `adv-${randomUUID()}`,
    missing: undefined,
    empty: "",
    "too-long": "d".repeat(129),
    space: "adv delivery",
    "non-ascii": "adv-délivery",
  };
  return forms[value];
}

function payload(c: GoldenCase): Buffer {
  if (c.body === "raw") return Buffer.from(c.raw ?? "");
  if (c.body === "oversize") return Buffer.alloc(MAX_BODY + 1, 0x20);
  const valid: Record<string, unknown> = {
    externalId: `adv-${randomUUID()}`,
    category: "MARKET_ALERT",
    title: `Golden adversarial ${c.id}`,
    publishedAt: new Date().toISOString(),
    severity: "MEDIUM",
  };
  // The patch replaces fields; a null value removes the field.
  const patched = Object.entries({ ...valid, ...c.patch }).filter(([, value]) => value !== null);
  return Buffer.from(JSON.stringify(Object.fromEntries(patched)));
}

function signature(kind: string, secret: string, ts: string, id: string, raw: Buffer): string | undefined {
  const good = hex(secret, ts, id, raw);
  const forms: Record<string, () => string | undefined> = {
    valid: () => `v1=${good}`,
    "wrong-secret": () => `v1=${hex(`${secret}-wrong`, ts, id, raw)}`,
    truncated: () => `v1=${good.slice(0, -2)}`,
    missing: () => undefined,
    empty: () => "",
    zeros: () => `v1=${ZEROS}`,
    uppercase: () => `v1=${good.toUpperCase()}`,
    "no-scheme": () => good,
    "v0-scheme": () => `v0=${good}`,
    "sha1-length": () => `v1=${good.slice(0, 40)}`,
    "trailing-garbage": () => `v1=${good}x`,
    "six-signatures": () => [`v1=${good}`, ...Array.from({ length: 5 }, () => `v1=${ZEROS}`)].join(","),
    "five-wrong": () => Array.from({ length: 5 }, (_, i) => `v1=${hex(`wrong-${String(i)}`, ts, id, raw)}`).join(","),
    "other-body": () => `v1=${hex(secret, ts, id, Buffer.concat([raw, Buffer.from("x")]))}`,
    "other-delivery": () => `v1=${hex(secret, ts, `${id}-other`, raw)}`,
    "other-timestamp": () => `v1=${hex(secret, String(Number(ts) - 1), id, raw)}`,
  };
  const form = forms[kind];
  if (form === undefined) throw new Error(`unknown signature form ${kind}`);
  return form();
}

interface Answer {
  status: number;
  code: string | undefined;
}

async function deliver(c: GoldenCase, src: { key: string; secret: string }): Promise<Answer> {
  const ts = timestamp(c.timestamp);
  const id = deliveryId(c.deliveryId);
  const raw = payload(c);
  const sig = signature(c.signature, src.secret, ts ?? "", id ?? "", raw);
  const sent = c.body === "tampered" ? Buffer.concat([raw, Buffer.from(" ")]) : raw;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (sig !== undefined) headers["x-aegis-signature"] = sig;
  if (ts !== undefined) headers["x-aegis-timestamp"] = ts;
  if (id !== undefined) headers["x-aegis-delivery-id"] = id;
  const key = c.source === "unknown" ? `adv-nosuch-${randomUUID().slice(0, 8)}` : src.key;
  const send = async (): Promise<Answer> => {
    const res = await fetch(`${BASE_URL}/webhooks/${key}`, { method: "POST", headers, body: sent });
    const text = await res.text();
    let code: string | undefined;
    try {
      code = (JSON.parse(text) as { error?: { code?: string } }).error?.code;
    } catch {
      code = undefined; // an ingress answer (413 from nginx) is HTML
    }
    return { status: res.status, code };
  };
  if (c.deliveryId === "replay") {
    const first = await send();
    expect(first.status, `${c.id}: the first delivery of a replayed id is accepted`).toBe(202);
  }
  return send();
}

describe("golden adversarial webhooks over the gateway (FR-EVAL-04, FR-WHK-02/03)", () => {
  let src: { key: string; secret: string };

  beforeAll(async () => {
    const w = await world();
    const key = `e2e-adv-${randomUUID().slice(0, 8)}`;
    const r = await call("POST", "/v1/webhook-sources", {
      token: w.a.users.TENANT_ADMIN.token,
      body: { sourceKey: key, displayName: "E2E golden adversarial" },
    });
    expect(r.status).toBe(201);
    src = { key, secret: String(r.body.data?.["signingSecret"]) };
  });

  it("FR-EVAL-04 the golden set has at least 30 cases", () => {
    expect(CASES.length).toBeGreaterThanOrEqual(30);
  });

  it.each(CASES.map((c) => [`${c.id}: ${c.attack}`, c] as const))("FR-EVAL-04 adversarial %s", async (_name, c) => {
    const answer = await deliver(c, src);
    const expected = c.expect.code === null ? { status: c.expect.status } : c.expect;
    const got = c.expect.code === null ? { status: answer.status } : answer;
    expect({ id: c.id, ...got }).toEqual({ id: c.id, ...expected });
  });
});
