// NFR-07 / §12 (Phase 18): no runtime logs a secret, a raw webhook body, file contents or unmasked PII. Values that
// exist only in this run (a Luhn-valid card number, an AWS-style access key, an email, a password, a bogus bearer
// token) are pushed through every flow that touches them, together with the run's real credentials (webhook signing
// secret, service-account secret, access tokens). Then every place telemetry is read from is searched for them:
//   - the stdout/stderr of every compose runtime since the test started: what the cluster's collector ships to
//     OpenObserve as logs (local stack only: E2E_LOG_SOURCE=docker, the default against a loopback BASE_URL);
//   - the local OpenObserve trace and log streams (the services' own OTLP logs, slice 18g), when
//     OPENOBSERVE_LOCAL_PASSWORD is set (scripts/dev/test-e2e.sh).
// A hit fails the test and names the runtime (or the span) and the kind of value, never the value itself.
import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes, randomInt, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { BASE_URL, call, login, world } from "../e2e/support/world.js";

const run = promisify(execFile);
const LOCAL = ["127.0.0.1", "localhost", "[::1]"].includes(new URL(BASE_URL).hostname);
const LOG_SOURCE = process.env["E2E_LOG_SOURCE"] ?? (LOCAL ? "docker" : "none");
const OO_URL = process.env["OPENOBSERVE_LOCAL_URL"] ?? "http://127.0.0.1:5080";
const OO_PASSWORD = process.env["OPENOBSERVE_LOCAL_PASSWORD"] ?? "";
const OO_USER = "dev@aegispulse.local";

/** A Luhn-valid 16-digit number with the 4111 test prefix (no real issuer). */
function cardNumber(): string {
  const digits = [4, 1, 1, 1, ...Array.from({ length: 11 }, () => randomInt(10))];
  const sum = digits
    .slice()
    .reverse()
    .reduce((acc, d, i) => acc + (i % 2 === 0 ? (d * 2 > 9 ? d * 2 - 9 : d * 2) : d), 0);
  return [...digits, (10 - (sum % 10)) % 10].join("");
}

const upper = (n: number): string =>
  Array.from({ length: n }, () => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[randomInt(32)]).join("");

interface Canary {
  readonly kind: string;
  readonly value: string;
}

/** The forms a value may take in a log line: as is, and the card number grouped in fours. */
function forms(c: Canary): string[] {
  return c.kind === "card number" ? [c.value, c.value.replace(/(\d{4})(?=\d)/g, "$1 ")] : [c.value];
}

function hits(text: string, canaries: readonly Canary[]): string[] {
  return canaries.filter((c) => forms(c).some((f) => text.includes(f))).map((c) => c.kind);
}

let lastSeen = "-";

async function poll<T>(probe: () => Promise<T | undefined>, what: string): Promise<T> {
  lastSeen = "-";
  for (let i = 0; i < 120; i++) {
    const v = await probe();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out waiting for ${what} (last seen: ${lastSeen})`);
}

/** Every compose runtime's output since `since` (stdout and stderr). */
async function composeLogs(since: Date): Promise<Map<string, string>> {
  const { stdout } = await run("docker", [
    "ps",
    "--filter",
    "label=com.docker.compose.project=aegispulse",
    "--format",
    '{{.Label "com.docker.compose.service"}} {{.Names}}',
  ]);
  const out = new Map<string, string>();
  for (const line of stdout.trim().split("\n").filter(Boolean)) {
    const [service, name] = line.split(" ");
    if (service === undefined || name === undefined) continue;
    const logs = await run("docker", ["logs", "--since", since.toISOString(), name], { maxBuffer: 256 * 1024 * 1024 });
    out.set(service, logs.stdout + logs.stderr);
  }
  return out;
}

/** Every record the local OpenObserve received in the window, page by page (stream "default" of org "default"). */
async function openObserveRecords(type: "traces" | "logs", since: Date): Promise<string[]> {
  const auth = `Basic ${Buffer.from(`${OO_USER}:${OO_PASSWORD}`).toString("base64")}`;
  const pages: string[] = [];
  const size = 1000;
  for (let from = 0; from < 100_000; from += size) {
    const res = await fetch(`${OO_URL}/api/default/_search?type=${type}`, {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({
        query: {
          sql: 'SELECT * FROM "default"',
          start_time: since.getTime() * 1000,
          end_time: (Date.now() + 60_000) * 1000,
          from,
          size,
        },
      }),
    });
    expect(res.status, `OpenObserve ${type} search`).toBe(200);
    const body = (await res.json()) as { hits?: unknown[] };
    const page = body.hits ?? [];
    pages.push(...page.map((h) => JSON.stringify(h)));
    if (page.length < size) break;
  }
  return pages;
}

describe("NFR-07 log redaction: seeded secrets and PII never reach the logs or traces", () => {
  it.skipIf(LOG_SOURCE !== "docker")(
    "NFR-07 a card number, an access key, an email, a password and the run's credentials appear in no runtime's output",
    async ({ annotate }) => {
      const since = new Date(Date.now() - 2_000);
      const w = await world();
      const admin = w.a.users.TENANT_ADMIN.token;
      const analyst = w.a.users.ANALYST.token;
      const pan = cardNumber();
      const awsKey = `AKIA${upper(16)}`;
      const email = `canary.${randomBytes(6).toString("hex")}@redaction.example`;
      const password = `Canary-${randomBytes(12).toString("hex")}`;
      const bearer = `canary${randomBytes(18).toString("hex")}`;

      // A signed webhook carrying the card number, the key and the email: gateway → ingestion → events (stage 1/2,
      // scanner) → orchestrator/cases, risk-scoring, data-intel facts.
      const key = `e2e-red-${randomUUID().slice(0, 8)}`;
      const src = await call("POST", "/v1/webhook-sources", {
        token: admin,
        body: { sourceKey: key, displayName: "E2E" },
      });
      expect(src.status).toBe(201);
      const signingSecret = String(src.body.data?.["signingSecret"]);
      const correlationId = `corr-${randomUUID()}`;
      const raw = Buffer.from(
        JSON.stringify({
          externalId: `e2e-${randomUUID()}`,
          category: "MARKET_ALERT",
          title: "E2E redaction check",
          publishedAt: new Date().toISOString(),
          severity: "MEDIUM",
          summary: `Client ${email} paid with card ${pan}; leaked key ${awsKey}`,
        }),
      );
      const ts = String(Math.floor(Date.now() / 1000));
      const deliveryId = `d-${randomUUID()}`;
      const sig = createHmac("sha256", signingSecret)
        .update(Buffer.concat([Buffer.from(`${ts}.${deliveryId}.`), raw]))
        .digest("hex");
      const delivered = await fetch(`${BASE_URL}/webhooks/${key}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-correlation-id": correlationId,
          "x-aegis-signature": `v1=${sig}`,
          "x-aegis-timestamp": ts,
          "x-aegis-delivery-id": deliveryId,
        },
        body: raw,
      });
      expect(delivered.status).toBe(202);

      // A text file with the same values: files (validation, clamd) → doc-extraction → scanner.
      const text = Buffer.from(`Settlement note ${randomUUID()}\nCard ${pan}, contact ${email}, key ${awsKey}\n`);
      const init = await call("POST", "/v1/files/uploads/init", {
        token: analyst,
        body: {
          filename: "note.txt",
          contentType: "text/plain",
          sizeBytes: text.length,
          sha256: createHash("sha256").update(text).digest("hex"),
          purpose: "FILING",
          allowDuplicate: true,
        },
      });
      expect(init.status).toBe(201);
      const upload = init.body.data as unknown as {
        fileId: string;
        upload: { url: string; headers: Record<string, string> };
      };
      expect(
        (await fetch(upload.upload.url, { method: "PUT", headers: upload.upload.headers, body: text })).status,
      ).toBe(200);
      expect((await call("POST", `/v1/files/uploads/${upload.fileId}/complete`, { token: analyst })).status).toBe(200);

      // A wrong password and a bogus bearer token: gateway and registry see both and must log neither.
      expect((await login(w.a.slug, w.a.users.ANALYST.email, password)).status).toBe(401);
      expect((await call("GET", "/v1/cases", { token: bearer })).status).toBe(401);

      await poll(async () => {
        // The card number puts the event in the restricted tier: COMPLIANCE_AUDITOR sees it.
        const r = await call("GET", `/v1/events?correlationId=${correlationId}&tier=restricted&eventType=external.`, {
          token: w.a.users.COMPLIANCE_AUDITOR.token,
        });
        const first = (r.body.data as unknown as Record<string, unknown>[] | undefined)?.[0];
        lastSeen = `HTTP ${String(r.status)}, ${first === undefined ? "not listed" : `status ${String(first["status"])}`}`;
        return first?.["status"] === "CLASSIFIED" ? first : undefined;
      }, "the webhook's event to be archived and classified");
      await poll(async () => {
        const r = await call("GET", `/v1/files/${upload.fileId}`, { token: analyst });
        const status = String(r.body.data?.["status"]);
        lastSeen = `HTTP ${String(r.status)}, status ${status}`;
        expect(status).not.toBe("FAILED");
        return status === "PROCESSED" ? status : undefined;
      }, "the file to be PROCESSED");
      await new Promise((r) => setTimeout(r, 5_000)); // late consumers: cases, data-intel facts, risk-scoring

      const canaries: Canary[] = [
        { kind: "card number", value: pan },
        { kind: "AWS access key", value: awsKey },
        { kind: "email", value: email },
        { kind: "password", value: password },
        { kind: "bearer token", value: bearer },
        { kind: "webhook signing secret", value: signingSecret },
        { kind: "service-account secret", value: w.a.integration.clientSecret },
        { kind: "access token", value: analyst },
        { kind: "access token", value: admin },
        { kind: "integration token", value: w.a.integration.token },
      ];

      const leaks: string[] = [];
      const logs = await composeLogs(since);
      expect(logs.size, "compose runtimes found").toBeGreaterThan(10);
      for (const [service, output] of logs) {
        for (const kind of hits(output, canaries)) leaks.push(`${service} logs: ${kind}`);
      }
      // Positive control: the search reads the flow's own lines (the correlation id is logged by design; the gateway logs
      // no requests), so a clean result means the values were not there, not that the logs were missed.
      const carrying = [...logs].filter(([, output]) => output.includes(correlationId)).map(([service]) => service);
      expect(carrying, "runtimes that logged the webhook's correlation id").toEqual(
        expect.arrayContaining(["ingestion", "events"]) as unknown,
      );
      let spanCount = 0;
      let logCount = 0;
      if (OO_PASSWORD !== "") {
        // Positive control as above: the flow's own log records arrive (batched exports), then all are searched.
        const records = await poll(async () => {
          const found = await openObserveRecords("logs", since);
          lastSeen = String(found.length);
          return found.some((r) => r.includes(correlationId)) ? found : undefined;
        }, "a log record of the webhook's flow in OpenObserve");
        logCount = records.length;
        for (const record of records) {
          const found = hits(record, canaries);
          if (found.length === 0) continue;
          const r = JSON.parse(record) as Record<string, unknown>;
          for (const kind of found) leaks.push(`log record ${String(r["service_name"])}: ${kind}`);
        }
        const spans = await openObserveRecords("traces", since);
        spanCount = spans.length;
        expect(
          spans.some((s) => s.includes(correlationId)),
          "a span of the webhook's flow in OpenObserve",
        ).toBe(true);
        for (const span of spans) {
          const found = hits(span, canaries);
          if (found.length === 0) continue;
          const s = JSON.parse(span) as Record<string, unknown>;
          for (const kind of found)
            leaks.push(`span ${String(s["service_name"])}/${String(s["operation_name"])}: ${kind}`);
        }
      }
      await annotate(
        `NFR-07 redaction: ${String(logs.size)} runtimes' output searched (${carrying.length} carry the flow), ` +
          `${OO_PASSWORD === "" ? "OpenObserve not searched (no OPENOBSERVE_LOCAL_PASSWORD)" : `${String(spanCount)} OpenObserve spans, ${String(logCount)} log records`}, ` +
          `${String(canaries.length)} values`,
      );
      expect([...new Set(leaks)].sort()).toEqual([]);
    },
    180_000,
  );
});
