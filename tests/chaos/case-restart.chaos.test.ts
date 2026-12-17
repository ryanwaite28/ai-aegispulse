// Chaos: the case path restarted mid-batch (PROJECT.md §11 Phase 18, NFR-02; FR-CASE-01/03/07, FR-AUD-01/03). Accounts
// send transactions, some scoring 70 or more and so opening a case, while orchestrator, risk-scoring and cases restart.
// Redelivered messages must leave exactly one evaluation, at most one case per transaction, no repeated transition, one
// audit entry per change, and an audit chain that still verifies.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { call, type World } from "../e2e/support/world.js";
import { localOnly, pool, restart, sleep, until, world } from "./support.js";

const ACCOUNTS = Number(process.env["CHAOS_BATCH"] ?? 25);
/** From the fourth transaction of an account within the hour, velocity lifts the score to 70 (§1.4.4). */
const PER_ACCOUNT = 8;
const SETTLED = ["SCORED", "CASE_OPENED"];
/** Where policy evaluation ends (FR-CASE-02): an account's first case scores 70 and clears, later ones escalate. */
const DECIDED = ["ESCALATED", "CLEARED"];

interface Transaction {
  readonly id: string;
  readonly processingStatus: string;
  readonly caseId: string | null;
  readonly score: number | undefined;
}
interface AuditEntry {
  readonly action: string;
  readonly subjectId: string;
  readonly after: { version?: number; status?: string } | null;
}

/** Submits one transaction twice under one idempotency key, retrying until it is accepted. */
async function submit(token: string, account: string): Promise<string> {
  const body = {
    idempotencyKey: `chaos-${randomUUID()}`,
    accountId: account,
    counterpartyId: `cp-${randomUUID().slice(0, 8)}`,
    counterpartyName: "Chaos Counterparty",
    amount: "60000.00",
    currency: "EUR",
    country: "IR",
    channel: "WIRE",
    occurredAt: new Date().toISOString(),
  };
  const once = async (): Promise<string> => {
    const r = await call("POST", "/v1/transactions", { token, body });
    expect([200, 202], JSON.stringify(r.body.error)).toContain(r.status);
    return String(r.body.data?.["transactionId"]);
  };
  const first = await once();
  expect(await once(), "the same key gives the same transaction").toBe(first);
  return first;
}

async function transaction(token: string, id: string): Promise<Transaction> {
  const r = await call("GET", `/v1/transactions/${id}`, { token });
  if (r.status !== 200) throw new Error(`transaction ${id}: ${String(r.status)}`);
  const d = r.body.data as unknown as {
    processingStatus: string;
    caseId: string | null;
    latestEvaluation: { score: number } | null;
  };
  return { id, processingStatus: d.processingStatus, caseId: d.caseId, score: d.latestEvaluation?.score };
}

async function pages<T>(path: string, token: string): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | undefined;
  do {
    const next = cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`;
    const r = await call("GET", `${path}${next}`, { token });
    expect(r.status, path).toBe(200);
    all.push(...((r.body.data ?? []) as unknown as T[]));
    cursor = r.body.meta?.nextCursor;
  } while (cursor !== undefined && cursor !== null);
  return all;
}

const repeated = (keys: readonly string[]): string[] => [...new Set(keys.filter((k, i) => keys.indexOf(k) !== i))];

async function assertCasesOnce(w: World, transactions: readonly Transaction[]): Promise<number> {
  const analyst = w.a.users.ANALYST.token; // reads cases; only the auditor reads the audit log
  const auditor = w.a.users.COMPLIANCE_AUDITOR.token;
  const risky = transactions.filter((t) => (t.score ?? 0) >= 70);
  const opened = transactions.flatMap((t) => (t.caseId === null ? [] : [t.caseId]));
  expect(risky.length, "transactions scoring 70 or more").toBeGreaterThan(0);
  expect(risky.filter((t) => t.caseId === null).map((t) => t.id)).toEqual([]);
  expect(repeated(opened), "one case per transaction").toEqual([]);

  const cases = await pages<{ id: string; status: string }>("/v1/cases?caseType=TRANSACTION_RISK&limit=100", analyst);
  expect(cases.map((c) => c.id).sort(), "no case without its transaction").toEqual([...opened].sort());

  const audit = await pages<AuditEntry>("/v1/audit?limit=100", auditor);
  const evaluations = audit.filter((e) => e.action === "RISK_EVALUATION_RECORDED");
  expect(evaluations, "one audited evaluation per transaction").toHaveLength(transactions.length);
  expect(repeated(evaluations.map((e) => e.subjectId))).toEqual([]);
  await pool(
    opened.map((id) => async () => {
      const r = await call("GET", `/v1/cases/${id}/timeline`, { token: analyst });
      expect(r.status).toBe(200);
      const steps = (r.body.data as unknown as { transitions: { toStatus: string; caseVersion: number }[] })
        .transitions;
      expect(steps.map((t) => t.toStatus)).toEqual([
        "OPEN",
        "ENRICHING",
        "POLICY_EVALUATED",
        cases.find((c) => c.id === id)?.status,
      ]);
      expect(repeated(steps.map((t) => String(t.caseVersion)))).toEqual([]);
      const mine = audit.filter((e) => e.subjectId === id).map((e) => `${e.action}:${String(e.after?.version)}`);
      expect(repeated(mine), `audit entries of case ${id}`).toEqual([]);
      expect(mine.filter((m) => m.startsWith("CASE_OPENED"))).toHaveLength(1);
      expect(mine.filter((m) => m.startsWith("CASE_TRANSITION"))).toHaveLength(steps.length - 1);
    }),
    8,
  );
  const chain = await call("GET", "/v1/audit/verify", { token: auditor });
  expect(chain.body.data).toMatchObject({ valid: true });
  return opened.length;
}

describe("chaos: restarts on the case path (NFR-02, FR-CASE-07)", () => {
  const total = ACCOUNTS * PER_ACCOUNT;
  it(`NFR-02 ${String(total)} transactions across restarts: no duplicate case, transition or audit entry`, async ({
    annotate,
  }) => {
    localOnly();
    const w = await world();
    const token = w.a.integration.token;
    const t0 = new Date();
    const faults = (async () => {
      await sleep(1_500);
      await restart("orchestrator", "risk-scoring");
      await sleep(1_500);
      await restart("cases");
    })();
    const ids = (
      await pool(
        Array.from({ length: ACCOUNTS }, () => async () => {
          const account = `acc-${randomUUID().slice(0, 8)}`;
          const mine: string[] = [];
          for (let i = 0; i < PER_ACCOUNT; i++) {
            mine.push(await submit(token, account));
            await sleep(250); // the batch spans the restarts
          }
          return mine;
        }),
        ACCOUNTS,
      )
    ).flat();
    await faults;
    const reader = w.a.users.ANALYST.token;
    const read = (): Promise<Transaction[]> =>
      pool(
        ids.map((id) => () => transaction(reader, id)),
        8,
      );
    await until("every transaction scored", 300_000, async () =>
      (await read()).every((t) => SETTLED.includes(t.processingStatus)),
    );
    const doneMs = Date.now() - t0.getTime();
    await until("every case decided", 120_000, async () => {
      const open = await pages<{ status: string }>("/v1/cases?caseType=TRANSACTION_RISK&limit=100", reader);
      return open.every((c) => DECIDED.includes(c.status));
    });
    const opened = await assertCasesOnce(w, await read());
    const dead = await call("GET", `/v1/ops/dead-letters?from=${t0.toISOString()}`, {
      token: w.pa,
      headers: { "x-aegis-tenant": w.a.id },
    });
    expect(dead.body.data, "dead letters").toEqual([]);
    await annotate(
      `${String(total)} transactions, each sent twice; all scored by ${String(doneMs)} ms; ${String(opened)} cases`,
    );
  }, 900_000);
});
