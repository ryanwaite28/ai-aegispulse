// FR-CON-02/03 against real PostgreSQL 18 (svc_ingestion, RLS as in production). The feed is a fake port serving the
// fixture documents: the fetch itself is covered in src/storage/feed-fetcher.test.ts.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Writable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ServicePrincipal, UserPrincipal } from "@aegispulse/ts-platform/auth";
import { IdempotencyRepository } from "@aegispulse/ts-platform/idempotency";
import { createLogger } from "@aegispulse/ts-platform/logging";
import { OutboxRepository, withTenantTransaction } from "@aegispulse/ts-platform/outbox";
import { startPostgres, type PostgresEnv } from "../../../../packages/ts-platform/tests/integration/env.js";
import { ConnectorRunRepository } from "../../src/db/connector-runs.repository.js";
import { ConnectorRepository } from "../../src/db/connectors.repository.js";
import type { Connector } from "../../src/domain/connector.js";
import { ConnectorService, type CreateConnectorInput } from "../../src/service/connectors.service.js";
import { RunConnectorUseCase } from "../../src/service/orchestrators/run-connector.usecase.js";
import { FeedFetchError, type FeedResult, type FeedValidators } from "../../src/service/ports.js";

const logger = createLogger({
  service: "ingestion",
  version: "test",
  env: "local",
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});
const fixture = (name: string): string => readFileSync(new URL(`../fixtures/feeds/${name}`, import.meta.url), "utf8");

let db: PostgresEnv;
let clock: Date;
let management: ConnectorService;
let runs: RunConnectorUseCase;
let active: Set<string> | "all";
/** What the fake feed answers next, and what it was asked. */
let answer: (url: string, validators: FeedValidators) => Promise<FeedResult>;
let asked: { url: string; allowedHosts: readonly string[]; validators: FeedValidators }[];

const scheduler: ServicePrincipal = {
  kind: "service",
  clientId: "svc-scheduler-trigger",
  actions: [],
  tokenId: "t",
} as never;
const ta = (tenantId: string): UserPrincipal => ({
  kind: "user",
  userId: randomUUID(),
  tenantId,
  tenantSlug: "t",
  roles: ["TENANT_ADMIN"],
  tokenId: randomUUID(),
});
const code = async (p: Promise<unknown>): Promise<string> => {
  const e = await p.catch((x: unknown) => x);
  return (e as { code?: string }).code ?? `no error: ${JSON.stringify(e)}`;
};
const rss = (over: Partial<CreateConnectorInput> = {}): CreateConnectorInput => ({
  connectorKey: "sec-press",
  kind: "RSS",
  url: "https://regulator.example.org/press.xml",
  schedule: { intervalMinutes: 30 },
  category: "REGULATION_PUBLISHED",
  ...over,
});
const register = async (principal: UserPrincipal, key: undefined, input: CreateConnectorInput): Promise<Connector> => {
  const connector = await management.create(principal, key, input);
  created.push([principal.tenantId, connector.id]);
  return connector;
};
const fetched = (name: string, etag: string | null = '"v1"'): FeedResult => ({
  kind: "fetched",
  body: fixture(name),
  etag,
  lastModified: null,
});

interface State {
  status: string;
  etag: string | null;
  last_item_published_at: Date | null;
  last_run_at: Date | null;
  next_run_at: Date;
  consecutive_failures: number;
  last_error: string | null;
}
const state = async (tenant: string, id: string): Promise<State> => {
  const r = await withTenantTransaction(db.pool, tenant, (tx) =>
    tx.query<State>(
      `SELECT status, etag, last_item_published_at, last_run_at, next_run_at, consecutive_failures, last_error
         FROM ingestion.connectors WHERE id = $1`,
      [id],
    ),
  );
  return r.rows[0] as State;
};
const outbox = async (tenant: string): Promise<{ routing_key: string; envelope: Record<string, unknown> }[]> =>
  (
    await db.pool.query<{ routing_key: string; envelope: Record<string, unknown> }>(
      "SELECT routing_key, envelope FROM ingestion.outbox_events WHERE tenant_id = $1 ORDER BY created_at, event_id",
      [tenant],
    )
  ).rows;
/** Every connector a test creates, so the next test can park it (the service role sees one tenant at a time). */
const created: [tenant: string, id: string][] = [];
const setNextRun = async (tenant: string, id: string, at: Date): Promise<void> => {
  await withTenantTransaction(db.pool, tenant, (tx) =>
    tx.query("UPDATE ingestion.connectors SET next_run_at = $2 WHERE id = $1", [id, at]),
  );
};
const items = async (tenant: string): Promise<number> =>
  Number(
    (
      await withTenantTransaction(db.pool, tenant, (tx) =>
        tx.query<{ n: string }>("SELECT count(*) AS n FROM ingestion.connector_items"),
      )
    ).rows[0]?.n,
  );

beforeAll(async () => {
  db = await startPostgres("ingestion");
  management = new ConnectorService({
    pool: db.pool,
    connectors: new ConnectorRepository(),
    outbox: new OutboxRepository("ingestion"),
    idempotency: new IdempotencyRepository("ingestion"),
    version: "abc1234",
    logger,
    now: () => clock,
  });
  runs = new RunConnectorUseCase({
    pool: db.pool,
    runs: new ConnectorRunRepository(),
    connectors: new ConnectorRepository(),
    outbox: new OutboxRepository("ingestion"),
    feeds: {
      fetch: (url, allowedHosts, validators) => {
        asked.push({ url, allowedHosts, validators });
        return answer(url, validators);
      },
    },
    tenants: { isActive: (tenantId) => Promise.resolve(active === "all" || active.has(tenantId)) },
    version: "abc1234",
    logger,
    now: () => clock,
  });
}, 600_000);

afterAll(async () => {
  await db?.stop();
});

beforeEach(async () => {
  clock = new Date("2026-12-08T10:00:00Z");
  active = "all";
  asked = [];
  answer = () => Promise.resolve(fetched("rss.xml"));
  // Each test starts with no connector due: the earlier tests' connectors are parked in the future.
  for (const [tenant, id] of created) await setNextRun(tenant, id, new Date("2099-01-01T00:00:00Z"));
  created.length = 0;
});

describe("connector runs (FR-CON-02, FR-CON-03)", () => {
  it("FR-CON-02 / FR-CON-03 a due connector is fetched once: items become events through the outbox, the cursor and schedule advance", async () => {
    const tenant = randomUUID();
    const connector = await register(ta(tenant), undefined, rss({ trustLevel: "TRUSTED" }));
    const summary = await runs.runDue(scheduler);
    expect(summary).toMatchObject({ processedCount: 1, failedCount: 0 });
    expect(asked).toEqual([
      {
        url: "https://regulator.example.org/press.xml",
        allowedHosts: ["regulator.example.org"],
        validators: { etag: null, lastModified: null },
      },
    ]);
    const published = await outbox(tenant);
    expect(published.map((m) => m.routing_key)).toEqual(Array(3).fill("external.regulatory.published"));
    // Three events of one run share a millisecond, so their order in the outbox is not the feed's.
    const order = published.find(
      (m) => (m.envelope["payload"] as { externalId?: string }).externalId === "press-2026-231",
    );
    expect(order?.envelope).toMatchObject({
      tenantId: tenant,
      eventType: "external.regulatory.published",
      source: "connector:sec-press",
      idempotencyKey: "connector:sec-press:press-2026-231:v1",
      classification: { source_trust_level: "TRUSTED", status: "INGESTED" },
      payload: { externalId: "press-2026-231", connectorId: connector.id, category: "REGULATION_PUBLISHED" },
    });
    expect(await items(tenant)).toBe(3);
    expect(await state(tenant, connector.id)).toMatchObject({
      status: "ACTIVE",
      etag: '"v1"',
      last_item_published_at: new Date("2026-12-07T14:30:00Z"),
      last_run_at: clock,
      next_run_at: new Date("2026-12-08T10:30:00Z"),
      consecutive_failures: 0,
      last_error: null,
    });
    // Not due again until the interval has passed.
    expect(await runs.runDue(scheduler)).toMatchObject({ processedCount: 0 });
    expect(asked).toHaveLength(1);
  });

  it("FR-CON-02 304 handling: the stored validators are sent, nothing is published, the schedule advances", async () => {
    const tenant = randomUUID();
    const connector = await register(ta(tenant), undefined, rss());
    await runs.runDue(scheduler);
    clock = new Date("2026-12-08T10:31:00Z");
    answer = (_url, validators) =>
      Promise.resolve(validators.etag === '"v1"' ? { kind: "not_modified" } : fetched("rss.xml"));
    expect(await runs.runDue(scheduler)).toMatchObject({ processedCount: 1, failedCount: 0 });
    expect(asked[1]?.validators).toEqual({ etag: '"v1"', lastModified: null });
    expect(await outbox(tenant)).toHaveLength(3);
    expect(await state(tenant, connector.id)).toMatchObject({
      etag: '"v1"',
      last_run_at: clock,
      next_run_at: new Date("2026-12-08T11:01:00Z"),
      last_item_published_at: new Date("2026-12-07T14:30:00Z"),
    });
  });

  it("FR-CON-03 duplicate items produce no new events: the same feed again, and the same items under a new ETag", async () => {
    const tenant = randomUUID();
    const connector = await register(ta(tenant), undefined, rss());
    const first = await runs.run({ connectorId: connector.id, tenantId: tenant }, false);
    expect(first).toMatchObject({ outcome: "ingested", newEvents: 3, duplicates: 0, skipped: 3 });
    answer = () => Promise.resolve(fetched("rss.xml", '"v2"'));
    const again = await runs.run({ connectorId: connector.id, tenantId: tenant }, true);
    expect(again).toMatchObject({ outcome: "ingested", newEvents: 0, duplicates: 3 });
    expect(await outbox(tenant)).toHaveLength(3);
    expect(await items(tenant)).toBe(3);
    expect((await state(tenant, connector.id)).etag).toBe('"v2"');
    // Another tenant with the same connector key and the same feed gets its own events.
    const other = randomUUID();
    const twin = await register(ta(other), undefined, rss());
    expect(await runs.run({ connectorId: twin.id, tenantId: other }, false)).toMatchObject({ newEvents: 3 });
    expect(await outbox(tenant)).toHaveLength(3);
  });

  it("FR-CON-03 every kind normalizes through the same path; the cursor never moves backwards", async () => {
    const tenant = randomUUID();
    const admin = ta(tenant);
    const atom = await register(
      admin,
      undefined,
      rss({ connectorKey: "exchange", kind: "ATOM", category: "MARKET_ALERT" }),
    );
    const edgar = await register(
      admin,
      undefined,
      rss({ connectorKey: "edgar", kind: "SEC_EDGAR_ATOM", category: "COMPLIANCE_DISCLOSURE" }),
    );
    const json = await register(
      admin,
      undefined,
      rss({
        connectorKey: "alerts",
        kind: "JSON_FEED",
        category: "MARKET_ALERT",
        mapping: { items: "$.data.alerts", externalId: "$.ref", title: "$.headline", publishedAt: "$.published" },
      }),
    );
    const served: Record<string, string> = {
      [atom.id]: "atom.xml",
      [edgar.id]: "edgar.atom.xml",
      [json.id]: "feed.json",
    };
    for (const id of [atom.id, edgar.id, json.id]) {
      answer = () => Promise.resolve(fetched(served[id] as string));
      expect(await runs.run({ connectorId: id, tenantId: tenant }, false)).toMatchObject({
        outcome: "ingested",
        newEvents: 2,
      });
    }
    const published = await outbox(tenant);
    expect(published.map((m) => [m.envelope["source"], m.routing_key]).sort()).toEqual([
      ["connector:alerts", "external.market.alert"],
      ["connector:alerts", "external.market.alert"],
      ["connector:edgar", "external.compliance.disclosed"],
      ["connector:edgar", "external.compliance.disclosed"],
      ["connector:exchange", "external.market.alert"],
      ["connector:exchange", "external.market.alert"],
    ]);
    // An older document later does not pull the cursor back.
    answer = () => Promise.resolve(fetched("rss.xml"));
    clock = new Date("2026-12-08T11:00:00Z");
    await runs.run({ connectorId: atom.id, tenantId: tenant }, true);
    expect((await state(tenant, atom.id)).last_item_published_at).toEqual(new Date("2026-12-08T07:45:00Z"));
  });

  it("FR-CON-04 a failed fetch or an unreadable document is counted on the connector; cursor, validators and events stay", async () => {
    const tenant = randomUUID();
    const connector = await register(ta(tenant), undefined, rss());
    await runs.runDue(scheduler);
    clock = new Date("2026-12-08T10:31:00Z");
    answer = () => Promise.reject(new FeedFetchError("HTTP_503"));
    // The feed's failure is the connector's state, not a failure of the job.
    expect(await runs.runDue(scheduler)).toMatchObject({ processedCount: 1, failedCount: 0 });
    expect(await state(tenant, connector.id)).toMatchObject({
      status: "ACTIVE",
      consecutive_failures: 1,
      last_error: "HTTP_503",
      etag: '"v1"',
      last_item_published_at: new Date("2026-12-07T14:30:00Z"),
      next_run_at: new Date("2026-12-08T11:01:00Z"),
    });
    clock = new Date("2026-12-08T11:02:00Z");
    answer = () =>
      Promise.resolve({ kind: "fetched", body: "<html>Sign in</html>", etag: '"page"', lastModified: null });
    const unreadable = await runs.run({ connectorId: connector.id, tenantId: tenant }, false);
    expect(unreadable).toMatchObject({ outcome: "failed", reason: "PARSE_NOT_A_FEED", consecutiveFailures: 2 });
    expect((await state(tenant, connector.id)).etag).toBe('"v1"');
    expect(await outbox(tenant)).toHaveLength(3);
    // The next good run clears the count.
    clock = new Date("2026-12-08T11:33:00Z");
    answer = () => Promise.resolve(fetched("rss.xml", '"v3"'));
    await runs.runDue(scheduler);
    expect(await state(tenant, connector.id)).toMatchObject({
      consecutive_failures: 0,
      last_error: null,
      etag: '"v3"',
    });
  });

  it("FR-CON-02 the advisory lock: of two runs of one connector at the same moment only one fetches", async () => {
    const tenant = randomUUID();
    const connector = await register(ta(tenant), undefined, rss());
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let entered: (() => void) | undefined;
    const inFetch = new Promise<void>((resolve) => (entered = resolve));
    answer = async () => {
      entered?.();
      await held;
      return fetched("rss.xml");
    };
    const ref = { connectorId: connector.id, tenantId: tenant };
    const slow = runs.run(ref, false);
    await inFetch;
    expect(await runs.run(ref, false)).toMatchObject({ outcome: "locked" });
    expect(await runs.run(ref, true)).toMatchObject({ outcome: "locked" });
    release?.();
    expect(await slow).toMatchObject({ outcome: "ingested", newEvents: 3 });
    expect(asked).toHaveLength(1);
    expect(await outbox(tenant)).toHaveLength(3);
    // The lock went with the transaction: the connector runs again when due.
    expect(await runs.run(ref, true)).toMatchObject({ outcome: "ingested", newEvents: 0, duplicates: 3 });
  });

  it("FR-CON-02 only ACTIVE, non-deleted, due connectors of active tenants run; the job is for the scheduler only", async () => {
    const tenant = randomUUID();
    const suspended = randomUUID();
    const admin = ta(tenant);
    const disabled = await register(admin, undefined, rss({ connectorKey: "disabled" }));
    await management.update(admin, undefined, { connectorId: disabled.id, status: "DISABLED" });
    const deleted = await register(admin, undefined, rss({ connectorKey: "deleted" }));
    await management.remove(admin, deleted.id);
    const later = await register(admin, undefined, rss({ connectorKey: "later" }));
    await setNextRun(tenant, later.id, new Date("2026-12-08T10:20:00Z"));
    const orphan = await register(ta(suspended), undefined, rss());
    active = new Set([tenant]);

    expect(await runs.runDue(scheduler)).toMatchObject({ processedCount: 1, failedCount: 0 }); // the suspended tenant's
    expect(asked).toEqual([]);
    expect((await state(suspended, orphan.id)).last_run_at).toBeNull();
    for (const id of [disabled.id, deleted.id, later.id]) {
      expect(await runs.run({ connectorId: id, tenantId: tenant }, false)).toMatchObject({ outcome: "not_due" });
    }
    // A manual run ignores the schedule, not the state.
    expect(await runs.run({ connectorId: later.id, tenantId: tenant }, true)).toMatchObject({ outcome: "ingested" });
    expect(await runs.run({ connectorId: disabled.id, tenantId: tenant }, true)).toMatchObject({ outcome: "not_due" });
    // Another tenant's id is not found through this tenant.
    expect(await runs.run({ connectorId: later.id, tenantId: suspended }, true)).toMatchObject({
      outcome: "tenant_inactive",
    });
    active = "all";
    expect(await runs.run({ connectorId: later.id, tenantId: suspended }, true)).toMatchObject({ outcome: "not_due" });

    const error = await runs.runDue(admin).catch((e: unknown) => e);
    expect((error as { code?: string }).code).toBe("FORBIDDEN");
  });

  it("FR-CON-03 the cursor advances only with the commit: a failure while storing leaves no item, no event, no cursor", async () => {
    const tenant = randomUUID();
    const connector = await register(ta(tenant), undefined, rss());
    const failing = new RunConnectorUseCase({
      pool: db.pool,
      runs: new ConnectorRunRepository(),
      connectors: new ConnectorRepository(),
      outbox: {
        enqueue: (() => {
          let calls = 0;
          const real = new OutboxRepository("ingestion");
          return async (
            tx: Parameters<OutboxRepository["enqueue"]>[0],
            m: Parameters<OutboxRepository["enqueue"]>[1],
          ) => {
            if (++calls === 2) throw new Error("outbox unavailable");
            return real.enqueue(tx, m);
          };
        })(),
      } as unknown as OutboxRepository,
      feeds: { fetch: () => Promise.resolve(fetched("rss.xml")) },
      tenants: { isActive: () => Promise.resolve(true) },
      version: "abc1234",
      logger,
      now: () => clock,
    });
    // The job reports a run it could not carry out; nothing of it is stored.
    expect(await failing.runDue(scheduler)).toMatchObject({ processedCount: 0, failedCount: 1 });
    expect(await outbox(tenant)).toEqual([]);
    expect(await items(tenant)).toBe(0);
    expect(await state(tenant, connector.id)).toMatchObject({
      etag: null,
      last_item_published_at: null,
      last_run_at: null,
      consecutive_failures: 0,
    });
    // Still due: the next poll stores everything.
    expect(await runs.runDue(scheduler)).toMatchObject({ processedCount: 1, failedCount: 0 });
    expect(await outbox(tenant)).toHaveLength(3);
  });

  it("FR-CON-04 five consecutive 500s pause the connector and request the N-05 notification; it stays paused until resumed", async () => {
    const tenant = randomUUID();
    const admin = ta(tenant);
    const connector = await register(admin, undefined, rss({ schedule: { intervalMinutes: 15 } }));
    const ref = { connectorId: connector.id, tenantId: tenant };
    answer = () => Promise.reject(new FeedFetchError("HTTP_500"));
    for (let failure = 1; failure <= 4; failure++) {
      expect(await runs.runDue(scheduler)).toMatchObject({ processedCount: 1, failedCount: 0 });
      expect(await state(tenant, connector.id)).toMatchObject({ status: "ACTIVE", consecutive_failures: failure });
      expect(await outbox(tenant)).toEqual([]);
      clock = new Date(clock.getTime() + 16 * 60_000);
    }
    const pausedAt = clock;
    expect(await runs.run(ref, false)).toMatchObject({
      outcome: "failed",
      reason: "HTTP_500",
      consecutiveFailures: 5,
      paused: true,
    });
    expect(await state(tenant, connector.id)).toMatchObject({
      status: "PAUSED_ERROR",
      consecutive_failures: 5,
      last_error: "HTTP_500",
    });
    const requested = await outbox(tenant);
    expect(requested).toHaveLength(1);
    expect(requested[0]?.routing_key).toBe("notification.requested");
    expect(requested[0]?.envelope).toMatchObject({
      tenantId: tenant,
      eventType: "notification.requested",
      source: "service:ingestion",
      payload: {
        templateId: "N-05",
        severity: "MEDIUM",
        notificationKey: `N-05:${connector.id}:${pausedAt.toISOString()}`,
        vars: { connectorKey: "sec-press", failures: 5 },
      },
    });
    // Paused: the poll passes it by, a manual run is refused, and nothing more is requested.
    clock = new Date(clock.getTime() + 60 * 60_000);
    const before = asked.length;
    expect(await runs.runDue(scheduler)).toMatchObject({ processedCount: 0 });
    expect(await code(runs.runNow(admin, connector.id))).toBe("CONFLICT");
    expect(asked).toHaveLength(before);
    expect(await outbox(tenant)).toHaveLength(1);
    // Resumed by the tenant admin: the count starts again, and it runs at the next poll.
    await management.update(admin, undefined, { connectorId: connector.id, status: "ACTIVE" });
    answer = () => Promise.resolve(fetched("rss.xml"));
    expect(await runs.runDue(scheduler)).toMatchObject({ processedCount: 1 });
    expect(await state(tenant, connector.id)).toMatchObject({
      status: "ACTIVE",
      consecutive_failures: 0,
      last_error: null,
    });
    // Four failures, a success and four more never reach five in a row.
    answer = () => Promise.reject(new FeedFetchError("TIMEOUT"));
    for (let n = 0; n < 4; n++) {
      clock = new Date(clock.getTime() + 16 * 60_000);
      await runs.run(ref, false);
    }
    expect(await state(tenant, connector.id)).toMatchObject({ status: "ACTIVE", consecutive_failures: 4 });
  });

  it("FR-CON-04 run now: a TENANT_ADMIN runs its connector at once, at most once a minute", async () => {
    const tenant = randomUUID();
    const admin = ta(tenant);
    const connector = await register(admin, undefined, rss());
    await setNextRun(tenant, connector.id, new Date("2026-12-08T18:00:00Z")); // not due for hours
    const ran = await runs.runNow(admin, connector.id);
    expect(ran).toMatchObject({
      id: connector.id,
      status: "ACTIVE",
      lastRunAt: clock.toISOString(),
      nextRunAt: "2026-12-08T10:30:00.000Z",
      consecutiveFailures: 0,
    });
    expect(await outbox(tenant)).toHaveLength(3);
    // Within the minute: refused, and the feed is not asked again.
    clock = new Date("2026-12-08T10:00:59Z");
    expect(await code(runs.runNow(admin, connector.id))).toBe("CONNECTOR_RUN_THROTTLED");
    expect(asked).toHaveLength(1);
    clock = new Date("2026-12-08T10:01:00Z");
    answer = () => Promise.reject(new FeedFetchError("HTTP_503"));
    // A feed that fails is the connector's state in the answer, not an error of the call.
    expect(await runs.runNow(admin, connector.id)).toMatchObject({ consecutiveFailures: 1, lastError: "HTTP_503" });
    // A scheduled run counts as a run of that minute too.
    clock = new Date("2026-12-08T10:40:00Z");
    answer = () => Promise.resolve(fetched("rss.xml"));
    await runs.runDue(scheduler);
    clock = new Date("2026-12-08T10:40:30Z");
    expect(await code(runs.runNow(admin, connector.id))).toBe("CONNECTOR_RUN_THROTTLED");

    // Who may: a TENANT_ADMIN user of the connector's tenant.
    const analyst = { ...admin, roles: ["ANALYST"] };
    expect(await code(runs.runNow(analyst, connector.id))).toBe("FORBIDDEN");
    expect(await code(runs.runNow(scheduler, connector.id))).toBe("FORBIDDEN");
    expect(await code(runs.runNow(ta(randomUUID()), connector.id))).toBe("NOT_FOUND");
    expect(await code(runs.runNow(admin, randomUUID()))).toBe("NOT_FOUND");
    await management.update(admin, undefined, { connectorId: connector.id, status: "DISABLED" });
    clock = new Date("2026-12-08T12:00:00Z");
    expect(await code(runs.runNow(admin, connector.id))).toBe("CONFLICT");
  });

  it("FR-CON-04 run now while another run holds the connector is throttled", async () => {
    const tenant = randomUUID();
    const admin = ta(tenant);
    const connector = await register(admin, undefined, rss());
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let entered: (() => void) | undefined;
    const inFetch = new Promise<void>((resolve) => (entered = resolve));
    answer = async () => {
      entered?.();
      await held;
      return fetched("rss.xml");
    };
    const scheduled = runs.run({ connectorId: connector.id, tenantId: tenant }, false);
    await inFetch;
    expect(await code(runs.runNow(admin, connector.id))).toBe("CONNECTOR_RUN_THROTTLED");
    release?.();
    await scheduled;
    expect(asked).toHaveLength(1);
  });
});
