// Schemathesis fuzz run of the public API (Phase 17 gateway hardening, NFR-08; spec docs/specs/gateway-hardening.md):
// every operation of the bundled /v1/openapi.json, generated inputs, with a synthetic TENANT_ADMIN token. Opt-in
// (FUZZ=1): it takes minutes and needs `uvx` (Python); `make fuzz-api` runs it against the compose stack. Excluded:
// GET /v1/stream (it never ends) and POST /webhooks/{sourceKey} (HMAC-signed; covered by the golden adversarial suite).
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BASE_URL, world } from "../e2e/support/world.js";

const SCHEMATHESIS = "schemathesis==4.35.3";
const REPORTS = fileURLToPath(new URL("../../ci-out/fuzz/", import.meta.url));
const CONFIG = fileURLToPath(new URL("./schemathesis.toml", import.meta.url));

describe.skipIf(process.env["FUZZ"] !== "1")("public API fuzz run (Schemathesis, NFR-08)", () => {
  it(
    "every public operation answers within its contract and never with a server error",
    { timeout: 1_800_000 },
    async () => {
      const w = await world();
      mkdirSync(REPORTS, { recursive: true });
      const r = spawnSync(
      "uvx",
      [
        "--from", SCHEMATHESIS, "schemathesis", "--config-file", CONFIG, "run", `${BASE_URL}/v1/openapi.json`,
        "--url", BASE_URL,
        "--checks", "all",
        "--max-examples", process.env["FUZZ_EXAMPLES"] ?? "25",
        "--exclude-operation-id", "getStream",
        "--exclude-path-regex", "^/webhooks/",
        "--generation-deterministic",
        "--request-timeout", "15",
        // Dev and prod sit behind the ingress limit of 20 requests/s per client IP (ZAP is held to 16): FUZZ_RATE_LIMIT=15/s.
        ...(process.env["FUZZ_RATE_LIMIT"] === undefined ? [] : ["--rate-limit", process.env["FUZZ_RATE_LIMIT"]]),
        "--report", "junit,ndjson",
        "--report-dir", REPORTS,
      ],
      {
        env: { ...process.env, AEGIS_FUZZ_TOKEN: w.a.users.TENANT_ADMIN.token },
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      },
    ); // prettier-ignore
      const tail = `${r.stdout}\n${r.stderr}`.split("\n").slice(-60).join("\n");
      expect(r.status, tail).toBe(0);
    },
  );
});
