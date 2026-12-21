// Local check of the §9.7 webhook health probe (job `webhook-health-probe`). Re-runnable.
//   1. The platform admin creates a throwaway TENANT_ADMIN in the seeded demo tenant (make seed first).
//   2. That admin creates the `health-probe` source, or rotates its secret on later runs. The secret is held in
//      memory and handed only to the probe process's environment; never printed or written.
//   3. The built scheduler-trigger runs the probe twice: the second run must be a 202 duplicate (nothing emitted).
//   4. The throwaway admin is disabled.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

const BASE = process.env["GATEWAY_URL"] ?? "http://127.0.0.1:8080";
const STATE = new URL("../../.seed-state.json", import.meta.url);
const TENANT_SLUG = "tenant-acme-capital";
const SOURCE_KEY = "health-probe";
const WORKER = new URL("../../workers/scheduler-trigger/dist/main.js", import.meta.url).pathname;

interface Reply {
  status: number;
  body: { data?: unknown; error?: { code: string; message: string } };
}

async function call(
  method: string,
  path: string,
  token?: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Reply> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? {} : (JSON.parse(text) as Reply["body"]) };
}

function data(r: Reply, expected: number, what: string): Record<string, unknown> {
  if (r.status !== expected) {
    throw new Error(`${what}: HTTP ${String(r.status)} ${r.body.error?.code ?? ""} ${r.body.error?.message ?? ""}`);
  }
  return r.body.data as Record<string, unknown>;
}

const out = (line: string): boolean => process.stdout.write(`demo-health-probe: ${line}\n`);

async function main(): Promise<void> {
  const paPassword = process.env["SEED_PA_PASSWORD"];
  if (paPassword === undefined || paPassword === "")
    throw new Error("SEED_PA_PASSWORD is not set (run via make demo-health-probe)");
  const state = (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {}) as Record<string, string>;
  const tenantId = state[TENANT_SLUG];
  if (tenantId === undefined) throw new Error(`no ${TENANT_SLUG} in .seed-state.json (run make seed first)`);

  const pa = String(
    data(
      await call("POST", "/v1/auth/login", undefined, {
        tenantSlug: "platform",
        email: process.env["SEED_PA_EMAIL"] ?? "admin@aegispulse.local",
        password: paPassword,
      }),
      200,
      "platform admin login",
    )["accessToken"],
  );
  const asTenant = { "x-aegis-tenant": tenantId };
  const email = `health-probe-demo-${randomBytes(4).toString("hex")}@acme-capital.example`;
  const password = `Demo-${randomBytes(18).toString("base64url")}`;
  const user = data(
    await call(
      "POST",
      "/v1/users",
      pa,
      { email, displayName: "Health probe demo (temporary)", roles: ["TENANT_ADMIN"], initialPassword: password },
      asTenant,
    ),
    201,
    "create temporary tenant admin",
  );
  try {
    const ta = String(
      data(
        await call("POST", "/v1/auth/login", undefined, { tenantSlug: TENANT_SLUG, email, password }),
        200,
        "tenant admin login",
      )["accessToken"],
    );
    const sources = data(
      await call("GET", "/v1/webhook-sources?limit=100", ta),
      200,
      "list sources",
    ) as unknown as Record<string, unknown>[];
    const existing = sources.find((s) => s["sourceKey"] === SOURCE_KEY);
    let sourceId: string;
    let secret: string;
    if (existing === undefined) {
      const created = data(
        await call("POST", "/v1/webhook-sources", ta, {
          sourceKey: SOURCE_KEY,
          displayName: "AegisPulse webhook health probe",
        }),
        201,
        "create source",
      );
      sourceId = String(created["id"]);
      secret = String(created["signingSecret"]);
      out(`created source ${SOURCE_KEY} (${sourceId})`);
    } else {
      sourceId = String(existing["id"]);
      secret = String(
        data(await call("POST", `/v1/webhook-sources/${sourceId}/rotate-secret`, ta), 200, "rotate secret")[
          "signingSecret"
        ],
      );
      out(`rotated the secret of ${SOURCE_KEY} (${sourceId}); the previous one stays valid 72 h`);
    }

    void sourceId;
    const lines: string[] = [];
    for (const run of [1, 2]) {
      const r = spawnSync(process.execPath, [WORKER, "webhook-health-probe"], {
        env: {
          PATH: process.env["PATH"] ?? "",
          AEGIS_ENV: "local",
          LOG_LEVEL: "info",
          OTEL_SDK_DISABLED: "true",
          HEALTH_PROBE_URL: `${BASE}/webhooks/${SOURCE_KEY}`,
          HEALTH_PROBE_SECRET: secret,
        },
        encoding: "utf8",
      });
      const line = r.stdout.trim().split("\n").pop() ?? "";
      const log = JSON.parse(line === "" ? "{}" : line) as { msg?: string; duplicate?: boolean; reason?: string };
      out(
        `run ${String(run)}: exit ${String(r.status)} ${log.msg ?? r.stderr.trim()} duplicate=${String(log.duplicate)}${log.reason === undefined ? "" : ` reason=${log.reason}`}`,
      );
      if (r.status !== 0 || log.msg !== "probe succeeded") throw new Error(`probe run ${String(run)} failed`);
      lines.push(String(log.duplicate));
    }
    if (lines[1] !== "true") throw new Error("the second probe was not a duplicate");
    out("ok: the second probe was a 202 duplicate");
  } finally {
    await retireDemoAdmins(pa, asTenant, String(user["id"]));
  }
}

/**
 * Disables earlier temporary admins, then this run's. The registry keeps at least one active TENANT_ADMIN per tenant
 * (409 LAST_TENANT_ADMIN). When the temporary admin is the only one, it stays active, but its password existed in this
 * process's memory only, so nobody can sign in as it. The next run's admin replaces it.
 */
async function retireDemoAdmins(pa: string, asTenant: Record<string, string>, currentId: string): Promise<void> {
  const users = data(
    await call("GET", "/v1/users?limit=100", pa, undefined, asTenant),
    200,
    "list users",
  ) as unknown as Record<string, unknown>[];
  const earlier = users.filter(
    (u) => u["id"] !== currentId && u["status"] === "ACTIVE" && String(u["email"]).startsWith("health-probe-demo-"),
  );
  let retired = 0;
  for (const u of earlier) {
    const r = await call("PATCH", `/v1/users/${String(u["id"])}`, pa, { status: "DISABLED" }, asTenant);
    if (r.status === 200) retired += 1;
  }
  if (retired > 0) out(`disabled ${String(retired)} earlier temporary admin(s)`);
  const r = await call("PATCH", `/v1/users/${currentId}`, pa, { status: "DISABLED" }, asTenant);
  if (r.status === 200) out("temporary tenant admin disabled");
  else if (r.body.error?.code === "LAST_TENANT_ADMIN") {
    out("temporary tenant admin kept active: it is the tenant's only admin (its password was never stored)");
  } else out(`could not disable the temporary admin (HTTP ${String(r.status)} ${r.body.error?.code ?? ""})`);
}

main().catch((error: unknown) => {
  process.stderr.write(`demo-health-probe: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
