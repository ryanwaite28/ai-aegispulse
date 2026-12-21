// §9.7 webhook health probe: a correctly signed delivery, the outcome mapping and the Uptime Kuma push.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PROBE_PAYLOAD, runProbe, sign, type Fetch, type ProbeConfig } from "./probe.js";

const SECRET = randomBytes(24).toString("hex"); // a fresh synthetic key per run
const PUSH = "https://uptime.example.org/api/push/TOKEN123?";
const base = {
  AEGIS_ENV: "local",
  LOG_LEVEL: "info",
  HEALTH_PROBE_URL: "https://api.example.org/webhooks/health-probe",
  HEALTH_PROBE_SECRET: SECRET,
  HEALTH_PROBE_PUSH_URL: PUSH,
} as unknown as ProbeConfig;

interface Call {
  url: string;
  init: RequestInit;
}

function fake(
  answer: () => Response | Promise<Response>,
  pushAnswer: () => Response = () => new Response("{}"),
): {
  fetchFn: Fetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetchFn: Fetch = (url, init) => {
    calls.push({ url, init });
    return Promise.resolve(url.startsWith("https://uptime.") ? pushAnswer() : answer());
  };
  return { fetchFn, calls };
}

const accepted = (duplicate: boolean): Response =>
  new Response(JSON.stringify({ data: { deliveryId: "d", eventId: "e", duplicate } }), { status: 202 });

describe("webhook health probe (PROJECT.md §9.7)", () => {
  it("§9.7 sends one delivery signed the way ingestion verifies it (FR-WHK-02), with the fixed payload", async () => {
    const { fetchFn, calls } = fake(() => accepted(true));
    const now = (): number => Date.parse("2026-12-21T12:00:00Z");
    await runProbe(base, fetchFn, now);
    const post = calls[0];
    expect(post?.url).toBe("https://api.example.org/webhooks/health-probe");
    const headers = post?.init.headers as Record<string, string>;
    const raw = post?.init.body as Buffer;
    expect(JSON.parse(raw.toString())).toEqual(PROBE_PAYLOAD);
    expect(headers["x-aegis-timestamp"]).toBe(String(Date.parse("2026-12-21T12:00:00Z") / 1000));
    expect(headers["x-aegis-delivery-id"]).toMatch(/^probe-[0-9a-f-]{36}$/);
    // Recompute as the verifier does: HMAC-SHA256 over `{timestamp}.{deliveryId}.{rawBody}`, constant-time compare.
    const expected = createHmac("sha256", SECRET)
      .update(`${headers["x-aegis-timestamp"] ?? ""}.${headers["x-aegis-delivery-id"] ?? ""}.`)
      .update(raw)
      .digest();
    const given = Buffer.from((headers["x-aegis-signature"] ?? "").replace(/^v1=/, ""), "hex");
    expect(given.length).toBe(32);
    expect(timingSafeEqual(given, expected)).toBe(true);
    expect(sign(SECRET, "1", "d", Buffer.from("x"))).not.toBe(sign(`${SECRET}x`, "1", "d", Buffer.from("x")));
  });

  it("§9.7 every run is a fresh delivery: a new delivery id each time, the same externalId", async () => {
    const { fetchFn, calls } = fake(() => accepted(true));
    await runProbe(base, fetchFn);
    await runProbe(base, fetchFn);
    const posts = calls.filter((c) => c.init.method === "POST");
    const ids = posts.map((c) => (c.init.headers as Record<string, string>)["x-aegis-delivery-id"]);
    expect(new Set(ids).size).toBe(2);
    expect(posts.map((c) => JSON.parse((c.init.body as Buffer).toString()).externalId)).toEqual([
      PROBE_PAYLOAD.externalId,
      PROBE_PAYLOAD.externalId,
    ]);
  });

  it("§9.7 202 duplicate (and the very first 202) is up; the push carries status, message and ping", async () => {
    for (const duplicate of [true, false]) {
      const { fetchFn, calls } = fake(() => accepted(duplicate));
      const result = await runProbe(base, fetchFn);
      expect(result).toMatchObject({ outcome: { kind: "ok", duplicate }, push: "sent" });
      const push = new URL(calls[1]?.url ?? "");
      expect(push.pathname).toBe("/api/push/TOKEN123");
      expect(push.searchParams.get("status")).toBe("up");
      expect(push.searchParams.get("msg")).toBe(duplicate ? "OK (duplicate)" : "OK (first delivery)");
      expect(Number(push.searchParams.get("ping"))).toBeGreaterThanOrEqual(0);
    }
  });

  it("§9.7 a rejection, a timeout or no connection is down, with the status and stable code only", async () => {
    const cases: [() => Response | Promise<Response>, string][] = [
      [
        () =>
          new Response(JSON.stringify({ error: { code: "WEBHOOK_SIGNATURE_INVALID", message: "secret detail" } }), {
            status: 401,
          }),
        "HTTP 401 WEBHOOK_SIGNATURE_INVALID",
      ],
      [() => new Response("<html>bad gateway</html>", { status: 502 }), "HTTP 502"],
      [() => Promise.reject(Object.assign(new Error("t"), { name: "TimeoutError" })), "timeout"],
      [() => Promise.reject(new TypeError("fetch failed")), "unreachable"],
      [() => new Response("not json", { status: 202 }), "unexpected 202 body"],
    ];
    for (const [answer, reason] of cases) {
      const { fetchFn, calls } = fake(answer);
      const result = await runProbe(base, fetchFn);
      expect(result.outcome).toMatchObject({ kind: "failed", reason });
      const push = new URL(calls[1]?.url ?? "");
      expect(push.searchParams.get("status")).toBe("down");
      expect(push.searchParams.get("msg")).toBe(reason);
      expect(calls[1]?.url).not.toContain("secret detail");
    }
  });

  it("§9.7 without the source secret or URL the run sends nothing; without a push URL nothing is pushed", async () => {
    const { fetchFn, calls } = fake(() => accepted(true));
    const noSecret = { ...base, HEALTH_PROBE_SECRET: undefined };
    expect(await runProbe(noSecret as ProbeConfig, fetchFn)).toEqual({
      outcome: { kind: "not-configured" },
      push: "skipped",
    });
    expect(calls).toHaveLength(0);
    const noPush = { ...base, HEALTH_PROBE_PUSH_URL: undefined };
    expect(await runProbe(noPush as ProbeConfig, fetchFn)).toMatchObject({ outcome: { kind: "ok" }, push: "skipped" });
    expect(calls).toHaveLength(1);
  });

  it("§9.7 a push that fails is reported, so the job can fail", async () => {
    const { fetchFn } = fake(
      () => accepted(true),
      () => new Response("", { status: 404 }),
    );
    expect((await runProbe(base, fetchFn)).push).toBe("failed");
  });
});
