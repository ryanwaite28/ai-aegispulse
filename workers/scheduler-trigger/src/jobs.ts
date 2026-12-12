// Job catalog: one CronJob name → one internal action (§5.7.4 svc-scheduler-trigger allowlist). Jobs are added in
// the phase that delivers their action (PROJECT.md §11).
import type { Config } from "./config.js";

interface JobBase {
  readonly baseUrl: (config: Config) => string;
  /** Whole-call budget; maintenance actions may page through object listings. */
  readonly timeoutMs: number;
}

/** Discriminated on the owning service so the trigger can use that service's typed client. */
export type JobDefinition =
  | (JobBase & { readonly service: "ingestion"; readonly action: "expirePreviousSecrets" | "runDueConnectors" })
  | (JobBase & { readonly service: "files"; readonly action: "sweepOrphans" | "purgeRetention" })
  | (JobBase & { readonly service: "events"; readonly action: "sweepPendingScans" | "purgeRetention" })
  | (JobBase & {
      readonly service: "cases";
      readonly action: "verifyAuditChain" | "runEnrichmentTimeouts" | "autoResolveCleared";
    })
  | (JobBase & {
      readonly service: "dataIntel";
      readonly action: "runRollups";
      readonly payload: { readonly scope: "today" | "yesterday" };
    })
  | (JobBase & {
      readonly service: "dataIntel";
      readonly action: "exportParquet" | "runDriftChecks";
      readonly payload: Record<string, never>;
    });

export const JOBS = {
  /** FR-WHK-08, hourly: expire PREVIOUS webhook secrets + sweep orphan raw objects. */
  "ingestion-secret-expiry": {
    service: "ingestion",
    action: "expirePreviousSecrets",
    baseUrl: (c) => c.INGESTION_URL,
    timeoutMs: 300_000,
  },
  /** FR-CON-02, every 15 min: every due connector is fetched once (at most 60 a call, each at most 10 s). */
  "connectors-run-due": {
    service: "ingestion",
    action: "runDueConnectors",
    baseUrl: (c) => c.INGESTION_URL,
    timeoutMs: 720_000,
  },
  /** FR-FILE-10, every 15 min: INITIATED files older than 1 h → EXPIRED, objects deleted. */
  "files-orphan-sweep": {
    service: "files",
    action: "sweepOrphans",
    baseUrl: (c) => c.FILES_URL,
    timeoutMs: 300_000,
  },
  /** FR-FILE-12, daily: purge objects and artifacts past each tenant's retentionDays (tombstones kept). */
  "files-retention": {
    service: "files",
    action: "purgeRetention",
    baseUrl: (c) => c.FILES_URL,
    timeoutMs: 900_000,
  },
  /** FR-CLS-06, every 15 min: events still waiting for Stage 2 (≤ 24 h old) get their scan requested again. */
  "events-pending-scans": {
    service: "events",
    action: "sweepPendingScans",
    baseUrl: (c) => c.EVENTS_URL,
    timeoutMs: 300_000,
  },
  /** FR-EVT-07 part 2, monthly: events expiring within 45 days → Parquet in the archive bucket, status ARCHIVED. */
  "events-cold-tier": {
    service: "events",
    action: "purgeRetention",
    baseUrl: (c) => c.EVENTS_URL,
    timeoutMs: 1_800_000,
  },
  /** FR-CASE-02, every 5 min: ENRICHING cases past their 10-min enrichment deadline get their policy evaluation. */
  "cases-enrichment-timeouts": {
    service: "cases",
    action: "runEnrichmentTimeouts",
    baseUrl: (c) => c.CASES_URL,
    timeoutMs: 300_000,
  },
  /** FR-CASE-02, daily: CLEARED cases with no new evidence for 7 days → RESOLVED. */
  "cases-auto-resolve": {
    service: "cases",
    action: "autoResolveCleared",
    baseUrl: (c) => c.CASES_URL,
    timeoutMs: 300_000,
  },
  /**
   * FR-AUD-03, nightly: verify every tenant's audit chain from its last verified seq (every Sunday UTC from seq 1, ADR-0019 / M-3); a broken chain emits
   * notification.requested N-06 (cases) and stays unverified. processedCount = entries checked.
   */
  "cases-audit-verify": {
    service: "cases",
    action: "verifyAuditChain",
    baseUrl: (c) => c.CASES_URL,
    timeoutMs: 900_000,
  },
  /** FR-INTEL-02, every 15 min: today's rollups for every tenant with facts (micro-batch). */
  "intel-rollups-today": {
    service: "dataIntel",
    action: "runRollups",
    payload: { scope: "today" },
    baseUrl: (c) => c.DATA_INTEL_URL,
    timeoutMs: 600_000,
  },
  /** FR-INTEL-02, nightly 02:00 UTC: the whole previous day's rollups. */
  "intel-rollups-nightly": {
    service: "dataIntel",
    action: "runRollups",
    payload: { scope: "yesterday" },
    baseUrl: (c) => c.DATA_INTEL_URL,
    timeoutMs: 1_800_000,
  },
  /** FR-INTEL-03, nightly 02:15 UTC (after the nightly rollups): PSI, confidence drop, disagreement; N-07 on breach. */
  "intel-drift-nightly": {
    service: "dataIntel",
    action: "runDriftChecks",
    payload: {},
    baseUrl: (c) => c.DATA_INTEL_URL,
    timeoutMs: 900_000,
  },
  /** FR-INTEL-06, nightly 02:30 UTC: the previous UTC day's fact tables → Parquet in the analytics bucket. */
  "intel-export-daily": {
    service: "dataIntel",
    action: "exportParquet",
    payload: {},
    baseUrl: (c) => c.DATA_INTEL_URL,
    timeoutMs: 1_800_000,
  },
} as const satisfies Record<string, JobDefinition>;

export type JobName = keyof typeof JOBS;

export function resolveJob(name: string | undefined): JobDefinition & { name: JobName } {
  if (name === undefined || !Object.hasOwn(JOBS, name)) {
    throw new UsageError(`unknown job ${JSON.stringify(name ?? "")}; known: ${Object.keys(JOBS).join(", ")}`);
  }
  const job = name as JobName;
  return { ...JOBS[job], name: job };
}

export class UsageError extends Error {}
