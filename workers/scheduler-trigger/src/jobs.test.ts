import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@aegispulse/ts-platform/config";
import { configSchema } from "./config.js";
import { JOBS, resolveJob, UsageError } from "./jobs.js";

const SEED = new URL(
  "../../../services/registry/src/main/resources/db/migration/R__seed_service_accounts.sql",
  import.meta.url,
);

describe("scheduler-trigger job catalog (§5.1, §5.7.4)", () => {
  it("FR-WHK-08 maps ingestion-secret-expiry to ingestion.expirePreviousSecrets", () => {
    const job = resolveJob("ingestion-secret-expiry");
    expect(`${job.service}.${job.action}`).toBe("ingestion.expirePreviousSecrets");
    const config = loadConfig(configSchema, {
      AEGIS_ENV: "local",
      REGISTRY_URL: "http://registry:8084",
      EVENTS_URL: "http://events:8083",
      DATA_INTEL_URL: "http://data-intel:8089",
      SERVICE_CLIENT_ID: "svc-scheduler-trigger",
      SERVICE_CLIENT_SECRET: "0".repeat(32),
    });
    expect(job.baseUrl(config)).toBe("http://ingestion:8081");
  });

  it("every job's action is on svc-scheduler-trigger's registry allowlist", () => {
    const seed = readFileSync(SEED, "utf8");
    const row = /\('svc-scheduler-trigger'[\s\S]*?ARRAY\[([\s\S]*?)\]\)/.exec(seed)?.[1] ?? "";
    for (const job of Object.values(JOBS)) expect(row).toContain(`'${job.service}.${job.action}'`);
  });

  it("FR-FILE-10/12 maps the files jobs to files.sweepOrphans / files.purgeRetention", () => {
    expect(`${resolveJob("files-orphan-sweep").service}.${resolveJob("files-orphan-sweep").action}`).toBe(
      "files.sweepOrphans",
    );
    expect(`${resolveJob("files-retention").service}.${resolveJob("files-retention").action}`).toBe(
      "files.purgeRetention",
    );
  });

  it("FR-CLS-06 maps the pending-scan sweep to events.sweepPendingScans", () => {
    const job = resolveJob("events-pending-scans");
    expect(`${job.service}.${job.action}`).toBe("events.sweepPendingScans");
  });

  it("FR-CON-02 maps the connector poll to ingestion.runDueConnectors", () => {
    const job = resolveJob("connectors-run-due");
    expect(`${job.service}.${job.action}`).toBe("ingestion.runDueConnectors");
    expect(job.timeoutMs).toBeGreaterThanOrEqual(60 * 10_000); // 60 connectors, 10 s each
  });

  it("FR-EVT-07 maps the monthly cold-tier export to events.purgeRetention", () => {
    const job = resolveJob("events-cold-tier");
    expect(`${job.service}.${job.action}`).toBe("events.purgeRetention");
  });

  it("FR-INTEL-02 maps the rollup jobs to dataIntel.runRollups with their scope", () => {
    const today = resolveJob("intel-rollups-today");
    const nightly = resolveJob("intel-rollups-nightly");
    expect(`${today.service}.${today.action}`).toBe("dataIntel.runRollups");
    expect(today.service === "dataIntel" && today.payload).toEqual({ scope: "today" });
    expect(nightly.service === "dataIntel" && nightly.payload).toEqual({ scope: "yesterday" });
  });

  it("FR-INTEL-06 maps the nightly export to dataIntel.exportParquet (the service picks the previous UTC day)", () => {
    const job = resolveJob("intel-export-daily");
    expect(`${job.service}.${job.action}`).toBe("dataIntel.exportParquet");
    expect(job.service === "dataIntel" && job.payload).toEqual({});
  });

  it("FR-INTEL-03 maps the nightly drift job to dataIntel.runDriftChecks", () => {
    const job = resolveJob("intel-drift-nightly");
    expect(`${job.service}.${job.action}`).toBe("dataIntel.runDriftChecks");
  });

  it("refuses unknown jobs (usage error, exit 2)", () => {
    expect(() => resolveJob("drop-everything")).toThrow(UsageError);
    expect(() => resolveJob(undefined)).toThrow(UsageError);
    expect(() => resolveJob("toString")).toThrow(UsageError); // no prototype keys
  });
});
