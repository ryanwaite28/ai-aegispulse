// Webhook health probe (PROJECT.md §9.7; job `webhook-health-probe`, CronJob `aegispulse-cron-webhook-probe`).
// Every run sends one freshly signed AEGIS_MARKET_EVENT_V1 delivery to the public webhook URL of the dedicated probe
// source, so it crosses Cloudflare, the ingress, the gateway and ingestion's verification exactly as a publisher's
// delivery does. The payload's externalId never changes: after the first run every probe is a duplicate (FR-WHK-05),
// answered 202 {duplicate: true}, and emits nothing. The outcome is pushed to an Uptime Kuma push monitor, which
// alerts through ntfy when a heartbeat is late or down.
// Not a service action and no SERVICE token: the probe is an external publisher, like any webhook source. It never
// logs the signing secret, the push URL (it carries the monitor's token) or response bodies.
import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import { platformEnvSchema } from "@aegispulse/ts-platform/config";

export const PROBE_JOB = "webhook-health-probe";

export const probeConfigSchema = platformEnvSchema.extend({
  /** Full public URL of the probe source, e.g. https://aegispulse-api.rmwhs-dev.space/webhooks/health-probe. */
  HEALTH_PROBE_URL: z.url().optional(),
  /** The probe source's signing secret (Infisical). Absent: the probe is not set up here and the run is a no-op. */
  HEALTH_PROBE_SECRET: z.string().min(16).optional(),
  /** Uptime Kuma push URL including its token (Infisical). Absent: the outcome is only the job's exit code. */
  HEALTH_PROBE_PUSH_URL: z.url().optional(),
});
export type ProbeConfig = z.output<typeof probeConfigSchema>;

/** The probe's fixed delivery content: same externalId every time, so it is stored once and then a duplicate. */
export const PROBE_PAYLOAD = {
  externalId: "aegispulse-health-probe",
  category: "COMPLIANCE_DISCLOSURE",
  title: "AegisPulse webhook health probe",
  publishedAt: "2026-01-01T00:00:00Z",
  severity: "INFO",
  version: 1,
} as const;

const PROBE_TIMEOUT_MS = 15_000;
const PUSH_TIMEOUT_MS = 10_000;

export type ProbeOutcome =
  | { readonly kind: "not-configured" }
  | { readonly kind: "ok"; readonly duplicate: boolean; readonly durationMs: number }
  | { readonly kind: "failed"; readonly reason: string; readonly durationMs: number };

export interface ProbeResult {
  readonly outcome: ProbeOutcome;
  /** "sent" | "failed" | "skipped" (no push URL, or nothing to report). */
  readonly push: "sent" | "failed" | "skipped";
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** v1 signature over `{timestamp}.{deliveryId}.{rawBody}` (FR-WHK-02), hex. */
export function sign(secret: string, timestamp: string, deliveryId: string, raw: Buffer): string {
  return createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(`${timestamp}.${deliveryId}.`), raw]))
    .digest("hex");
}

export async function runProbe(
  config: ProbeConfig,
  fetchFn: Fetch = fetch,
  now: () => number = Date.now,
): Promise<ProbeResult> {
  if (config.HEALTH_PROBE_URL === undefined || config.HEALTH_PROBE_SECRET === undefined) {
    return { outcome: { kind: "not-configured" }, push: "skipped" };
  }
  const started = now();
  const outcome = await deliver(config.HEALTH_PROBE_URL, config.HEALTH_PROBE_SECRET, fetchFn, now, started);
  const push = await report(config.HEALTH_PROBE_PUSH_URL, outcome, fetchFn);
  return { outcome, push };
}

async function deliver(
  url: string,
  secret: string,
  fetchFn: Fetch,
  now: () => number,
  started: number,
): Promise<ProbeOutcome> {
  const raw = Buffer.from(JSON.stringify(PROBE_PAYLOAD));
  const timestamp = String(Math.floor(now() / 1000));
  const deliveryId = `probe-${randomUUID()}`;
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-aegis-signature": `v1=${sign(secret, timestamp, deliveryId, raw)}`,
        "x-aegis-timestamp": timestamp,
        "x-aegis-delivery-id": deliveryId,
      },
      body: raw,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch (error: unknown) {
    const reason = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "unreachable";
    return { kind: "failed", reason, durationMs: now() - started };
  }
  const durationMs = now() - started;
  if (res.status !== 202) {
    // The status and the stable error code only: never the body's message.
    return { kind: "failed", reason: `HTTP ${String(res.status)}${await errorCode(res)}`, durationMs };
  }
  const duplicate = await duplicateFlag(res);
  if (duplicate === undefined) return { kind: "failed", reason: "unexpected 202 body", durationMs };
  return { kind: "ok", duplicate, durationMs };
}

async function errorCode(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { code?: unknown } };
    const code = body.error?.code;
    return typeof code === "string" && /^[A-Z_]{1,64}$/.test(code) ? ` ${code}` : "";
  } catch {
    return "";
  }
}

async function duplicateFlag(res: Response): Promise<boolean | undefined> {
  try {
    const body = (await res.json()) as { data?: { duplicate?: unknown } };
    const flag = body.data?.duplicate;
    return typeof flag === "boolean" ? flag : undefined;
  } catch {
    return undefined;
  }
}

/** Uptime Kuma push API: GET {pushUrl}?status=up|down&msg=…&ping=<ms>. */
async function report(
  pushUrl: string | undefined,
  outcome: ProbeOutcome,
  fetchFn: Fetch,
): Promise<ProbeResult["push"]> {
  if (pushUrl === undefined || outcome.kind === "not-configured") return "skipped";
  const target = new URL(pushUrl);
  if (outcome.kind === "ok") {
    target.searchParams.set("status", "up");
    target.searchParams.set("msg", outcome.duplicate ? "OK (duplicate)" : "OK (first delivery)");
  } else {
    target.searchParams.set("status", "down");
    target.searchParams.set("msg", outcome.reason);
  }
  target.searchParams.set("ping", String(outcome.durationMs));
  try {
    const res = await fetchFn(target.toString(), { method: "GET", signal: AbortSignal.timeout(PUSH_TIMEOUT_MS) });
    return res.ok ? "sent" : "failed";
  } catch {
    return "failed";
  }
}
