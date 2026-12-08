// FR-CON-01 through the gateway against the compose stack: a TENANT_ADMIN registers, lists, changes and deletes feed
// connectors; an http URL and an interval out of bounds are refused; another tenant sees nothing.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { call, world } from "./support/world.js";

const connector = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  connectorKey: `e2e-con-${randomUUID().slice(0, 8)}`,
  kind: "RSS",
  url: "https://feeds.example.com/press.xml",
  schedule: { intervalMinutes: 30 },
  category: "REGULATION_PUBLISHED",
  ...over,
});

describe("connector management over the gateway (FR-CON-01)", () => {
  it("FR-CON-01 register → list → disable → enable → delete; the key is free again afterwards", async () => {
    const w = await world();
    const token = w.a.users.TENANT_ADMIN.token;
    const body = connector();
    const created = await call("POST", "/v1/connectors", { token, body });
    expect(created.status, JSON.stringify(created.body.error)).toBe(201);
    expect(created.body.data).toMatchObject({
      connectorKey: body["connectorKey"],
      kind: "RSS",
      allowedHosts: ["feeds.example.com"],
      trustLevel: "UNTRUSTED",
      status: "ACTIVE",
      consecutiveFailures: 0,
    });
    const id = String(created.body.data?.["id"]);

    const listed = await call("GET", "/v1/connectors?limit=100", { token });
    expect((listed.body.data as unknown as { id: string }[]).map((c) => c.id)).toContain(id);

    const disabled = await call("PATCH", `/v1/connectors/${id}`, { token, body: { status: "DISABLED" } });
    expect(disabled.body.data).toMatchObject({ status: "DISABLED" });
    const enabled = await call("PATCH", `/v1/connectors/${id}`, {
      token,
      body: { status: "ACTIVE", schedule: { intervalMinutes: 60 } },
    });
    expect(enabled.body.data).toMatchObject({ status: "ACTIVE", schedule: { intervalMinutes: 60 } });

    // Tenant B neither sees nor changes tenant A's connector.
    const other = w.b.users.TENANT_ADMIN.token;
    expect((await call("GET", "/v1/connectors?limit=100", { token: other })).body.data).toEqual([]);
    expect((await call("PATCH", `/v1/connectors/${id}`, { token: other, body: { status: "DISABLED" } })).status).toBe(
      404,
    );

    expect((await call("DELETE", `/v1/connectors/${id}`, { token })).status).toBe(200);
    expect((await call("DELETE", `/v1/connectors/${id}`, { token })).status).toBe(404);
    expect((await call("POST", "/v1/connectors", { token, body })).status).toBe(201);
  });

  it("FR-CON-01 an http URL, an interval out of bounds, a JSON_FEED without mapping and a taken key are refused", async () => {
    const w = await world();
    const token = w.a.users.TENANT_ADMIN.token;
    const refused = async (over: Record<string, unknown>): Promise<{ status: number; code: string | undefined }> => {
      const r = await call("POST", "/v1/connectors", { token, body: connector(over) });
      return { status: r.status, code: r.body.error?.code };
    };
    const invalid = { status: 422, code: "VALIDATION_ERROR" };
    expect(await refused({ url: "http://feeds.example.com/press.xml" })).toEqual(invalid);
    expect(await refused({ url: "https://127.0.0.1/press.xml" })).toEqual(invalid);
    expect(await refused({ schedule: { intervalMinutes: 14 } })).toEqual(invalid);
    expect(await refused({ schedule: { intervalMinutes: 1441 } })).toEqual(invalid);
    expect(await refused({ kind: "JSON_FEED" })).toEqual(invalid);
    expect(
      await refused({ kind: "JSON_FEED", mapping: { items: "$..items", title: "$.t", publishedAt: "$.p" } }),
    ).toEqual(invalid);
    const taken = connector();
    expect((await call("POST", "/v1/connectors", { token, body: taken })).status).toBe(201);
    expect(await refused({ connectorKey: taken["connectorKey"] })).toEqual({ status: 409, code: "CONFLICT" });
    // Only a TENANT_ADMIN: an ANALYST of the same tenant is refused by the gateway.
    const analyst = await call("POST", "/v1/connectors", { token: w.a.users.ANALYST.token, body: connector() });
    expect(analyst.status).toBe(403);
  });

  it("FR-CON-04 run now: the run is recorded on the connector, and a second run within a minute is 429", async () => {
    const w = await world();
    const token = w.a.users.TENANT_ADMIN.token;
    // A name that never resolves (RFC 6761): the run fails in the guarded fetch without any outbound connection.
    const created = await call("POST", "/v1/connectors", {
      token,
      body: connector({ url: "https://feeds.example.invalid/press.xml" }),
    });
    expect(created.status, JSON.stringify(created.body.error)).toBe(201);
    const id = String(created.body.data?.["id"]);

    const ran = await call("POST", `/v1/connectors/${id}/run`, { token });
    expect(ran.status, JSON.stringify(ran.body.error)).toBe(200);
    // A feed that fails is the connector's state, not an error of the call.
    expect(ran.body.data).toMatchObject({ id, status: "ACTIVE", consecutiveFailures: 1, lastError: "FETCH_FAILED" });
    expect(ran.body.data?.["lastRunAt"]).toEqual(expect.any(String));

    const again = await call("POST", `/v1/connectors/${id}/run`, { token });
    expect({ status: again.status, code: again.body.error?.code }).toEqual({
      status: 429,
      code: "CONNECTOR_RUN_THROTTLED",
    });
    expect((await call("POST", `/v1/connectors/${id}/run`, { token: w.a.users.ANALYST.token })).status).toBe(403);
    expect((await call("POST", `/v1/connectors/${id}/run`, { token: w.b.users.TENANT_ADMIN.token })).status).toBe(404);
    const disabled = await call("PATCH", `/v1/connectors/${id}`, { token, body: { status: "DISABLED" } });
    expect(disabled.status).toBe(200);
    expect((await call("POST", `/v1/connectors/${id}/run`, { token })).status).toBe(409);
  });
});
