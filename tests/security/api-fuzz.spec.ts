// Schemathesis fuzz run of the public API (Phase 17 gateway hardening, NFR-08; spec docs/specs/gateway-hardening.md):
// every operation of the bundled /v1/openapi.json, generated inputs, with a synthetic TENANT_ADMIN token. Opt-in
// (FUZZ=1): it takes minutes and needs `uvx` (Python); `make fuzz-api` runs it against the compose stack. Excluded:
// GET /v1/stream (it never ends) and POST /webhooks/{sourceKey} (HMAC-signed; covered by the golden adversarial suite).
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BASE_URL, world } from "../e2e/support/world.js";

const SCHEMATHESIS = "schemathesis==4.35.3";
const REPORTS = fileURLToPath(new URL("../../ci-out/fuzz/", import.meta.url));
const BASE_CONFIG = fileURLToPath(new URL("./schemathesis.toml", import.meta.url));

/**
 * Through the Cloudflare edge (FUZZ_EDGE=1, ci/fuzz-api.sh), TRACE never reaches the gateway: the edge answers its
 * own HTML 405 without an Allow header (fuzz run 7 on dev, 64 findings, all that page). The run then leaves TRACE
 * out of the undeclared-method probes; every other method is still probed, and the local run (straight to the
 * gateway) still probes TRACE, where the gateway answers 405 with Allow.
 */
function config(): string {
  if (process.env["FUZZ_EDGE"] !== "1") return BASE_CONFIG;
  const edge = `${REPORTS}schemathesis.edge.toml`;
  const methods = '["get", "put", "post", "delete", "options", "patch", "query"]';
  writeFileSync(edge, `${readFileSync(BASE_CONFIG, "utf8")}\n[phases.coverage]\nunexpected-methods = ${methods}\n`);
  return edge;
}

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
        "--from", SCHEMATHESIS, "schemathesis", "--config-file", config(), "run", `${BASE_URL}/v1/openapi.json`,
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
