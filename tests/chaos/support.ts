// Chaos scenarios (PROJECT.md §11 Phase 18, NFR-02, NFR-10; spec docs/specs/NFR-02-10-chaos.md): shared pieces. The
// scenarios run against the local compose stack only: every fault is injected with `docker compose` and never
// against a cluster (prod is never chaos-tested, ADR-0014; dev runs need the owner's go-ahead each time).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { expect } from "vitest";
import { BASE_URL, call, world, type World } from "../e2e/support/world.js";

const LOCAL = ["127.0.0.1", "localhost", "[::1]"].includes(new URL(BASE_URL).hostname);
const COMPOSE = ["compose", "--env-file", ".env", "-f", "deploy/compose/docker-compose.yml"];
/** The same stack with toxiproxy between events and the sensitivity-scanner. */
const SLOW_SCANNER = [...COMPOSE, "-f", "deploy/compose/chaos.yml"];
const TOXIPROXY = "http://127.0.0.1:8474";
const ROOT = new URL("../../", import.meta.url);

/** Stops the run unless it targets the local stack: faults are injected with docker compose only. */
export function localOnly(): void {
  if (!LOCAL) throw new Error(`chaos: ${BASE_URL} is not the local stack; scenarios inject faults with docker compose`);
}

const run = promisify(execFile);

/** `docker compose restart <services...>` on the local stack; resolves when the containers are back up. */
export async function restart(...services: string[]): Promise<void> {
  localOnly();
  await run("docker", [...COMPOSE, "restart", ...services], { cwd: ROOT });
}

/** Runs a command in a running container of the local stack and returns its output. */
export async function inContainer(service: string, ...command: string[]): Promise<string> {
  localOnly();
  return (await run("docker", [...COMPOSE, "exec", "-T", service, ...command], { cwd: ROOT })).stdout;
}

/** One scheduler-trigger job, as its CronJob would run it (the image built by the stack, no rebuild). */
export async function job(name: string): Promise<void> {
  localOnly();
  await run("docker", [...COMPOSE, "--profile", "tools", "run", "--rm", "--no-deps", "scheduler-trigger", name], {
    cwd: ROOT,
  });
}

/** The JSON log lines a service wrote since `since`. */
export async function logs(service: string, since: Date): Promise<Record<string, unknown>[]> {
  localOnly();
  const { stdout } = await run(
    "docker",
    [...COMPOSE, "logs", "--no-log-prefix", "--no-color", "--since", since.toISOString(), service],
    { cwd: ROOT, maxBuffer: 256 * 1024 * 1024 },
  );
  return stdout.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line) as Record<string, unknown>];
    } catch {
      return []; // not a structured line
    }
  });
}

async function toxiproxy(method: string, path: string, body?: unknown): Promise<void> {
  const res = await fetch(`${TOXIPROXY}${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`toxiproxy ${method} ${path}: ${String(res.status)} ${await res.text()}`);
}

export async function until(what: string, timeoutMs: number, ok: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + timeoutMs;
  let last: unknown; // a service being restarted may refuse a check; the last refusal is reported on a timeout
  for (;;) {
    try {
      if (await ok()) return;
      last = undefined;
    } catch (error: unknown) {
      last = error;
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`, { cause: last });
    await sleep(1_000);
  }
}

/** Routes events' scanner calls through toxiproxy and delays every answer by `latencyMs`. The runner undoes it on exit. */
export async function slowScanner(latencyMs: number): Promise<void> {
  localOnly();
  await run("docker", [...SLOW_SCANNER, "up", "-d", "--no-deps", "--no-build", "toxiproxy"], { cwd: ROOT });
  await until("toxiproxy", 30_000, async () => (await fetch(`${TOXIPROXY}/version`)).ok);
  await toxiproxy("POST", "/populate", [
    { name: "scanner", listen: "0.0.0.0:8087", upstream: "sensitivity-scanner:8087", enabled: true },
  ]);
  await toxiproxy("POST", "/proxies/scanner/toxics", {
    name: "slow",
    type: "latency",
    stream: "downstream",
    attributes: { latency: latencyMs },
  });
  await run("docker", [...SLOW_SCANNER, "up", "-d", "--no-deps", "--no-build", "events"], { cwd: ROOT });
  await until("events", 60_000, async () => (await fetch("http://127.0.0.1:8083/readyz")).ok);
}

/** The scanner answers at its normal speed again; events keeps its route through the proxy. */
export const healScanner = (): Promise<void> => toxiproxy("DELETE", "/proxies/scanner/toxics/slow");

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * A unique externalId without digit runs. A UUID sometimes holds 13-19 digits that pass Luhn (measured: 145 in a
 * million; 399 with a counter in front), which rules-v1 masks as a card number (§1.4.2), so the archived externalId no
 * longer equals the one sent and looks lost. Masking is not what these scenarios test.
 */
export const uniqueId = (label: string): string =>
  `chaos-${label}-${randomBytes(16)
    .toString("hex")
    .replace(/\d/g, (d) => "ghijklmnop".charAt(Number(d)))}`;

export interface Source {
  readonly key: string;
  readonly secret: string;
  readonly token: string;
}

/** A fresh webhook source of tenant a (TRUSTED, so the publisher's severity counts, §1.4.3). */
export async function source(w: World, label: string): Promise<Source> {
  const token = w.a.users.TENANT_ADMIN.token;
  const key = `chaos-${label}-${randomUUID().slice(0, 8)}`;
  const r = await call("POST", "/v1/webhook-sources", {
    token,
    body: { sourceKey: key, displayName: `Chaos ${label}`, trustLevel: "TRUSTED" },
  });
  expect(r.status, "create webhook source").toBe(201);
  return { key, secret: String(r.body.data?.["signingSecret"]), token };
}

export interface Delivery {
  readonly raw: Buffer;
  readonly headers: Record<string, string>;
}

/** A signed delivery of `body` (the same delivery id and timestamp give byte-identical requests). */
export function delivery(
  s: Source,
  body: Record<string, unknown>,
  correlationId: string,
  deliveryId = `d-${randomUUID()}`,
  ts = String(Math.floor(Date.now() / 1000)),
): Delivery {
  const raw = Buffer.from(JSON.stringify(body));
  const sig = createHmac("sha256", s.secret)
    .update(Buffer.concat([Buffer.from(`${ts}.${deliveryId}.`), raw]))
    .digest("hex");
  return {
    raw,
    headers: {
      "content-type": "application/json",
      "x-correlation-id": correlationId,
      "x-aegis-signature": `v1=${sig}`,
      "x-aegis-timestamp": ts,
      "x-aegis-delivery-id": deliveryId,
    },
  };
}

export interface Answer {
  readonly status: number;
  readonly code: string | undefined;
  readonly duplicate: boolean | undefined;
  readonly eventId: string | undefined;
}

export async function send(s: Source, d: Delivery): Promise<Answer> {
  const res = await fetch(`${BASE_URL}/webhooks/${s.key}`, { method: "POST", headers: d.headers, body: d.raw });
  const text = await res.text();
  const body = (text === "" ? {} : JSON.parse(text)) as {
    data?: { duplicate?: boolean; eventId?: string | null };
    error?: { code?: string };
  };
  return {
    status: res.status,
    code: body.error?.code,
    duplicate: body.data?.duplicate,
    eventId: body.data?.eventId ?? undefined,
  };
}

/** Runs `tasks` with at most `width` in flight; results in input order. */
export async function pool<T>(tasks: readonly (() => Promise<T>)[], width: number): Promise<T[]> {
  const out = new Array<T>(tasks.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < tasks.length) {
      const i = next++;
      const task = tasks[i];
      if (task !== undefined) out[i] = await task();
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, tasks.length) }, worker));
  return out;
}

export const alert = (externalId: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  externalId,
  category: "MARKET_ALERT",
  title: `Chaos ${externalId}`,
  publishedAt: new Date().toISOString(),
  severity: "MEDIUM",
  ...extra,
});

/** A dependency restarted by the scenario is not ready yet (503): the caller polls again. */
class NotReady extends Error {}

/** Every archived `external.*` event of a correlation id, all pages (as COMPLIANCE_AUDITOR: both tiers). */
export async function archived(w: World, correlationId: string): Promise<Record<string, unknown>[]> {
  const token = w.a.users.COMPLIANCE_AUDITOR.token;
  const all: Record<string, unknown>[] = [];
  for (const tier of ["standard", "restricted"]) {
    let cursor: string | undefined;
    do {
      const q = `correlationId=${correlationId}&eventType=external.&tier=${tier}&limit=100${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`;
      const r = await call("GET", `/v1/events?${q}`, { token });
      if (r.status === 503) throw new NotReady(`list events: 503 ${r.body.error?.code ?? ""}`);
      expect(r.status, `list events (${tier})`).toBe(200);
      all.push(...((r.body.data ?? []) as unknown as Record<string, unknown>[]));
      cursor = r.body.meta?.nextCursor;
    } while (cursor !== undefined && cursor !== null);
  }
  return all;
}

/** Waits until `count` events of the correlation id are archived and CLASSIFIED; returns them. */
export async function settled(
  w: World,
  correlationId: string,
  count: number,
  timeoutMs = 240_000,
): Promise<Record<string, unknown>[]> {
  const until = Date.now() + timeoutMs;
  let last: Record<string, unknown>[] = [];
  while (Date.now() < until) {
    try {
      last = await archived(w, correlationId);
    } catch (e) {
      if (!(e instanceof NotReady)) throw e;
      await sleep(2_000);
      continue;
    }
    if (last.length >= count && last.every((e) => e["status"] === "CLASSIFIED")) return last;
    await sleep(2_000);
  }
  const states = last.reduce<Record<string, number>>((acc, e) => {
    const s = String(e["status"]);
    acc[s] = (acc[s] ?? 0) + 1;
    return acc;
  }, {});
  throw new Error(`timed out: ${String(last.length)}/${String(count)} archived, states ${JSON.stringify(states)}`);
}

/** The zero-loss / zero-duplicate assertions shared by every scenario (NFR-02): every accepted externalId archived
 *  exactly once, no status transition twice, no dead letter. */
export async function assertExactlyOnce(
  w: World,
  events: readonly Record<string, unknown>[],
  externalIds: readonly string[],
): Promise<void> {
  const token = w.a.users.COMPLIANCE_AUDITOR.token;
  const pa = w.token("PLATFORM_ADMIN");
  const counts = new Map<string, number>();
  const wanted = new Set(externalIds);
  const strays: string[] = [];
  const repeated: string[] = [];
  const deadLettered: string[] = [];
  await pool(
    events.map((e) => async () => {
      const id = String(e["eventId"]);
      const full = await call("GET", `/v1/events/${id}?tier=${String(e["tier"])}`, { token });
      expect(full.status, `event ${id}`).toBe(200);
      const payload = full.body.data?.["payload"] as Record<string, unknown> | undefined;
      const externalId = String(payload?.["externalId"]);
      counts.set(externalId, (counts.get(externalId) ?? 0) + 1);
      if (!wanted.has(externalId)) {
        const d: Record<string, unknown> = full.body.data ?? {};
        strays.push(
          JSON.stringify({
            id,
            tier: e["tier"],
            status: d["status"],
            source: d["source"],
            eventType: d["eventType"],
            payloadKeys: payload === undefined ? null : Object.keys(payload),
            dataKeys: Object.keys(d),
          }),
        );
      }
      const history = (full.body.data?.["statusHistory"] as unknown as { status: string }[]).map((h) => h.status);
      if (new Set(history).size !== history.length) repeated.push(`${id}: ${history.join(",")}`);
      const dead = await call("GET", `/v1/ops/dead-letters?eventId=${id}`, {
        token: pa,
        headers: { "x-aegis-tenant": w.a.id },
      });
      expect(dead.status, `dead letters of ${id}`).toBe(200);
      if ((dead.body.data as unknown as unknown[]).length > 0) deadLettered.push(id);
    }),
    8,
  );
  const lost = externalIds.filter((id) => !counts.has(id));
  const doubled = [...counts].filter(([, n]) => n > 1).map(([id]) => id);
  const found = { archived: events.length, lost, doubled, repeated, deadLettered };
  expect(found, JSON.stringify({ ...found, strays, doubledCounts: doubled.map((id) => [id, counts.get(id)]) })).toEqual(
    {
      archived: externalIds.length,
      lost: [],
      doubled: [],
      repeated: [],
      deadLettered: [],
    },
  );
}

export interface Fault {
  /** Inject after this many deliveries have been started. */
  readonly after: number;
  readonly services: readonly string[];
  /** Keep the services stopped this long (stop → wait → start); without it, a plain restart. */
  readonly downMs?: number;
}

/** `docker compose stop`, a wait, then `start`: an outage of a known length. `mark` records each step. */
export async function outage(services: readonly string[], downMs: number, mark: (what: string) => void): Promise<void> {
  localOnly();
  await run("docker", [...COMPOSE, "stop", ...services], { cwd: ROOT });
  mark(`${services.join(",")} stopped`);
  await sleep(downMs);
  mark(`${services.join(",")} starting`);
  await run("docker", [...COMPOSE, "start", ...services], { cwd: ROOT });
}

/**
 * Sends `count` distinct webhooks (`width` in flight) while restarting `faults` services in the background. A
 * delivery that gets no 202 is sent again under the same delivery id, like a publisher retrying; a 409
 * WEBHOOK_REPLAY_DETECTED on a retry means an earlier attempt was stored. Returns the accepted externalIds and how many
 * attempts did not get an answer the first time.
 */
export async function batchWithFaults(
  s: Source,
  correlationId: string,
  count: number,
  width: number,
  faults: readonly Fault[],
  everyMs = 50,
): Promise<{ accepted: string[]; retried: number; timeline: string[] }> {
  const t0 = Date.now();
  const at = (): string => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
  const timeline: string[] = [];
  let started = 0;
  let retried = 0;
  const pending: Promise<void>[] = [];
  const due = [...faults].sort((a, b) => a.after - b.after);
  const accepted: string[] = [];
  const one = async (): Promise<void> => {
    const n = started++;
    while (due.length > 0 && (due[0]?.after ?? Infinity) <= n) {
      const f = due.shift();
      if (f !== undefined) {
        const what = f.downMs === undefined ? "restart" : `stop for ${String(f.downMs / 1000)}s`;
        timeline.push(`${at()} ${what} ${f.services.join(",")} (after ${String(n)} deliveries)`);
        const mark = (what: string): void => void timeline.push(`${at()} ${what}`);
        const fault = f.downMs === undefined ? restart(...f.services) : outage(f.services, f.downMs, mark);
        pending.push(fault.then(() => void timeline.push(`${at()} ${f.services.join(",")} up`)));
      }
    }
    await sleep(n * everyMs - (Date.now() - t0)); // paced: the batch spans the faults
    const externalId = uniqueId(String(n));
    const deliveryId = `d-${randomUUID()}`;
    for (let attempt = 0; attempt < 120; attempt++) {
      let a: Answer;
      try {
        a = await send(s, delivery(s, alert(externalId), correlationId, deliveryId));
      } catch {
        a = { status: 0, code: "NETWORK", duplicate: undefined, eventId: undefined };
      }
      if (a.status === 202 || (attempt > 0 && a.code === "WEBHOOK_REPLAY_DETECTED")) {
        accepted.push(externalId);
        if (accepted.length % Math.max(1, Math.floor(count / 4)) === 0)
          timeline.push(`${at()} ${String(accepted.length)} accepted`);
        return;
      }
      if (attempt === 0) retried++;
      await sleep(1_000);
    }
    throw new Error(`delivery ${deliveryId} was never accepted`);
  };
  await pool(
    Array.from({ length: count }, () => one),
    width,
  );
  timeline.push(`${at()} last delivery accepted`);
  await Promise.all(pending);
  return { accepted, retried, timeline };
}

export { world };
