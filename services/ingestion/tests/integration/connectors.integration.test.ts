// FR-CON-01 against real PostgreSQL 18 (migrated by the migrate image; the pool connects as svc_ingestion, so RLS and
// grants apply as in production). Reuses the ts-platform integration environment.
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { UserPrincipal } from "@aegispulse/ts-platform/auth";
import { IdempotencyRepository } from "@aegispulse/ts-platform/idempotency";
import { createLogger } from "@aegispulse/ts-platform/logging";
import { OutboxRepository, withTenantTransaction } from "@aegispulse/ts-platform/outbox";
import { startPostgres, type PostgresEnv } from "../../../../packages/ts-platform/tests/integration/env.js";
import { ConnectorRepository } from "../../src/db/connectors.repository.js";
import { ConnectorService, type CreateConnectorInput } from "../../src/service/connectors.service.js";

const logger = createLogger({
  service: "ingestion",
  version: "test",
  env: "local",
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});
let db: PostgresEnv;
let clock = new Date("2026-12-08T10:00:00Z");
let service: ConnectorService;

const ta = (tenantId: string, roles = ["TENANT_ADMIN"]): UserPrincipal => ({
  kind: "user",
  userId: randomUUID(),
  tenantId,
  tenantSlug: "t",
  roles,
  tokenId: randomUUID(),
});

const code = async (p: Promise<unknown>): Promise<string> => {
  const e = await p.catch((x: unknown) => x);
  return (e as { code?: string }).code ?? `no error: ${JSON.stringify(e)}`;
};

const rss = (over: Partial<CreateConnectorInput> = {}): CreateConnectorInput => ({
  connectorKey: "sec-press",
  kind: "RSS",
  url: "https://feeds.example.com/press.xml",
  schedule: { intervalMinutes: 30 },
  category: "REGULATION_PUBLISHED",
  ...over,
});

beforeAll(async () => {
  db = await startPostgres("ingestion");
  service = new ConnectorService({
    pool: db.pool,
    connectors: new ConnectorRepository(),
    outbox: new OutboxRepository("ingestion"),
    idempotency: new IdempotencyRepository("ingestion"),
    version: "abc1234",
    logger,
    now: () => clock,
  });
}, 600_000);

afterAll(async () => {
  await db?.stop();
});

describe("connector management (FR-CON-01)", () => {
  it("FR-CON-01 registers a connector: host allowlisted, UNTRUSTED and ACTIVE by default, due at once", async () => {
    const tenant = randomUUID();
    const created = await service.create(ta(tenant), undefined, rss({ url: "https://Feeds.Example.com/press.xml" }));
    expect(created).toMatchObject({
      tenantId: tenant,
      connectorKey: "sec-press",
      kind: "RSS",
      url: "https://feeds.example.com/press.xml",
      allowedHosts: ["feeds.example.com"],
      schedule: { intervalMinutes: 30 },
      category: "REGULATION_PUBLISHED",
      trustLevel: "UNTRUSTED",
      mapping: null,
      status: "ACTIVE",
      lastRunAt: null,
      nextRunAt: clock.toISOString(),
      consecutiveFailures: 0,
      lastError: null,
    });
    const json = await service.create(
      ta(tenant),
      undefined,
      rss({
        connectorKey: "json-feed",
        kind: "JSON_FEED",
        trustLevel: "TRUSTED",
        mapping: { items: "$.items", title: "$.title", publishedAt: "$.date_published" },
      }),
    );
    expect(json).toMatchObject({ kind: "JSON_FEED", trustLevel: "TRUSTED", mapping: { items: "$.items" } });
  });

  it("FR-CON-01 an http URL, an interval out of bounds and a JSON_FEED without mapping are rejected; nothing is stored", async () => {
    const tenant = randomUUID();
    const admin = ta(tenant);
    expect(await code(service.create(admin, undefined, rss({ url: "http://feeds.example.com/press.xml" })))).toBe(
      "VALIDATION_ERROR",
    );
    expect(await code(service.create(admin, undefined, rss({ schedule: { intervalMinutes: 14 } })))).toBe(
      "VALIDATION_ERROR",
    );
    expect(await code(service.create(admin, undefined, rss({ schedule: { intervalMinutes: 1441 } })))).toBe(
      "VALIDATION_ERROR",
    );
    expect(await code(service.create(admin, undefined, rss({ kind: "JSON_FEED" })))).toBe("VALIDATION_ERROR");
    expect((await service.list(admin, {})).items).toEqual([]);
    // The table refuses the same values on its own (a second line of defence, as the service role).
    const direct = withTenantTransaction(db.pool, tenant, (tx) =>
      tx.query(
        `INSERT INTO ingestion.connectors (tenant_id, connector_key, kind, url, allowed_hosts, interval_minutes, default_category)
         VALUES ($1, 'direct', 'RSS', 'http://feeds.example.com/x', '{feeds.example.com}', 30, 'MARKET_ALERT')`,
        [tenant],
      ),
    );
    expect(await code(direct)).toBe("23514");
  });

  it("FR-CON-01 only a TENANT_ADMIN user manages connectors, and only its own tenant's", async () => {
    const a = randomUUID();
    const b = randomUUID();
    const created = await service.create(ta(a), undefined, rss());
    expect(await code(service.create(ta(a, ["ANALYST"]), undefined, rss({ connectorKey: "other" })))).toBe("FORBIDDEN");
    expect(await code(service.list(ta(a, ["COMPLIANCE_AUDITOR"]), {}))).toBe("FORBIDDEN");
    const servicePrincipal = { kind: "service", clientId: "svc-x", actions: [], tokenId: "t" } as never;
    expect(await code(service.list(servicePrincipal, {}))).toBe("FORBIDDEN");
    // Tenant B sees nothing of tenant A and cannot change or delete it.
    expect((await service.list(ta(b), {})).items).toEqual([]);
    expect(await code(service.update(ta(b), undefined, { connectorId: created.id, status: "DISABLED" }))).toBe(
      "NOT_FOUND",
    );
    expect(await code(service.remove(ta(b), created.id))).toBe("NOT_FOUND");
    // The same key is free in another tenant and taken in its own.
    expect((await service.create(ta(b), undefined, rss())).tenantId).toBe(b);
    expect(await code(service.create(ta(a), undefined, rss()))).toBe("CONFLICT");
  });

  it("FR-CON-01 update: disable and enable, new URL resets the cursor, trust change is audited through the outbox", async () => {
    const tenant = randomUUID();
    const admin = ta(tenant);
    const created = await service.create(admin, undefined, rss());
    // As if it had run and failed: a cursor, validators and a failure count.
    await withTenantTransaction(db.pool, tenant, (tx) =>
      tx.query(
        `UPDATE ingestion.connectors SET etag = '"v1"', last_modified = 'x', last_item_published_at = now(),
                last_run_at = $2, next_run_at = $3, consecutive_failures = 5, last_error = 'HTTP 500', status = 'PAUSED_ERROR'
          WHERE id = $1`,
        [created.id, new Date("2026-12-08T09:50:00Z"), new Date("2026-12-08T10:20:00Z")],
      ),
    );
    clock = new Date("2026-12-08T10:05:00Z");
    // Changing a field of a paused connector does not resume it.
    const stillPaused = await service.update(admin, undefined, { connectorId: created.id, category: "MARKET_ALERT" });
    expect(stillPaused).toMatchObject({ status: "PAUSED_ERROR", consecutiveFailures: 5, category: "MARKET_ALERT" });
    expect(stillPaused.nextRunAt).toBe("2026-12-08T10:20:00.000Z");
    // Setting ACTIVE resumes it: failures cleared, due at once.
    const resumed = await service.update(admin, undefined, { connectorId: created.id, status: "ACTIVE" });
    expect(resumed).toMatchObject({ status: "ACTIVE", consecutiveFailures: 0, lastError: null });
    expect(resumed.nextRunAt).toBe(clock.toISOString());
    // A new interval counts from the last run.
    const slower = await service.update(admin, undefined, {
      connectorId: created.id,
      schedule: { intervalMinutes: 60 },
    });
    expect(slower.nextRunAt).toBe("2026-12-08T10:50:00.000Z");
    // A new URL is another feed.
    const moved = await service.update(admin, undefined, {
      connectorId: created.id,
      url: "https://news.example.org/feed",
    });
    expect(moved).toMatchObject({ url: "https://news.example.org/feed", allowedHosts: ["news.example.org"] });
    const cursor = await withTenantTransaction(db.pool, tenant, (tx) =>
      tx.query<{ etag: string | null; last_modified: string | null; last_item_published_at: Date | null }>(
        "SELECT etag, last_modified, last_item_published_at FROM ingestion.connectors WHERE id = $1",
        [created.id],
      ),
    );
    expect(cursor.rows[0]).toEqual({ etag: null, last_modified: null, last_item_published_at: null });
    expect(
      await code(service.update(admin, undefined, { connectorId: created.id, url: "http://x.example.org/" })),
    ).toBe("VALIDATION_ERROR");
    expect(
      await code(service.update(admin, undefined, { connectorId: created.id, mapping: { items: "$.items" } })),
    ).toBe("VALIDATION_ERROR");

    const disabled = await service.update(admin, undefined, { connectorId: created.id, status: "DISABLED" });
    expect(disabled.status).toBe("DISABLED");

    const trusted = await service.update(admin, undefined, { connectorId: created.id, trustLevel: "TRUSTED" });
    expect(trusted.trustLevel).toBe("TRUSTED");
    const audit = await db.pool.query<{ routing_key: string; envelope: { payload: Record<string, unknown> } }>(
      "SELECT routing_key, envelope FROM ingestion.outbox_events WHERE tenant_id = $1",
      [tenant],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]?.routing_key).toBe("ops.audit.source_trust_changed");
    expect(audit.rows[0]?.envelope.payload).toMatchObject({
      sourceId: created.id,
      sourceKey: "sec-press",
      before: "UNTRUSTED",
      after: "TRUSTED",
      actorId: admin.userId,
    });
  });

  it("FR-CON-01 create and update are idempotent by key; delete is soft and frees the key; lists page by keyset", async () => {
    const tenant = randomUUID();
    const admin = ta(tenant);
    const key = randomUUID();
    const first = await service.create(admin, key, rss());
    const again = await service.create(admin, key, rss());
    expect(again.id).toBe(first.id);
    expect(await code(service.create(admin, key, rss({ connectorKey: "another" })))).toBe("IDEMPOTENCY_KEY_REUSED");
    for (const n of [1, 2, 3]) await service.create(admin, undefined, rss({ connectorKey: `feed-${n}` }));
    const page1 = await service.list(admin, { limit: 3 });
    expect(page1.items).toHaveLength(3);
    expect(page1.nextCursor).toBeDefined();
    const page2 = await service.list(admin, { limit: 3, cursor: page1.nextCursor });
    expect(page2.items.map((c) => c.connectorKey)).toEqual(["feed-3"]);
    expect(page2.nextCursor).toBeUndefined();
    expect(await code(service.list(admin, { cursor: "bm90LWEtY3Vyc29y" }))).toBe("VALIDATION_ERROR");

    await service.remove(admin, first.id);
    expect((await service.list(admin, {})).items.map((c) => c.connectorKey)).not.toContain("sec-press");
    expect(await code(service.remove(admin, first.id))).toBe("NOT_FOUND");
    expect(await code(service.update(admin, undefined, { connectorId: first.id, status: "DISABLED" }))).toBe(
      "NOT_FOUND",
    );
    const kept = await withTenantTransaction(db.pool, tenant, (tx) =>
      tx.query<{ deleted: boolean }>(
        "SELECT deleted_at IS NOT NULL AS deleted FROM ingestion.connectors WHERE id = $1",
        [first.id],
      ),
    );
    expect(kept.rows[0]?.deleted).toBe(true);
    expect((await service.create(admin, undefined, rss())).id).not.toBe(first.id);
  });
});
