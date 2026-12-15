// HTTP Idempotency-Key for the Events service's mutations (§3, NFR-02; Phase 17 "HTTP idempotency on every mutation").
// Same contract as the PostgreSQL kit: a repeat with the same key and body gets the first answer; the same key with a
// different body is 409 IDEMPOTENCY_KEY_REUSED; a request that fails stores nothing. Mongo has no row lock to wait
// on, so the first request holds a short claim (kept alive while the action runs) and a concurrent repeat waits for
// its answer.
//
// Security review (2026-12-15):
// - Callers run the action's whole authorization (role, tenant, "a person") before run(), so a stored answer only goes
//   to a caller allowed to make the request.
// - Keys are scoped by tenant AND caller: one user's key never answers another's request.
// - An action whose answer carries event or dead-letter content stores a reference (codec), and a repeat re-reads it
//   with the caller's current read rights: no copy of restricted-tier content outside its tier, no stale answer after
//   an elevation.
import { DomainError } from "@aegispulse/ts-platform/errors";
import { sha256Hex } from "@aegispulse/ts-platform/idempotency";
import type { Logger } from "@aegispulse/ts-platform/logging";
import type { IdempotencyRecord, IdempotencyRecordRepository } from "../db/idempotency.repository.js";

const KEY_PATTERN = /^[\x21-\x7e]{1,128}$/; // printable ASCII, ≤ 128 (§3, the contract's IdempotencyKey)
const TTL_MS = 24 * 3600 * 1000;
export const CLAIM_MS = 30_000;
const HEARTBEAT_MS = CLAIM_MS / 3;
const POLL_MS = 100;

export interface IdempotentRequest {
  /** The tenant the action runs for; undefined/null for a PLATFORM_ADMIN action across tenants. */
  readonly tenantId: string | null | undefined;
  /** The authenticated caller (`user:{id}`, `integration:{clientId}`). */
  readonly subject: string;
  readonly scope: string;
  readonly key: string | undefined;
  readonly request: unknown;
}

/** What is stored for an answer, and how a repeat turns it back into one. */
export interface AnswerCodec<T> {
  store(answer: T): unknown;
  load(stored: unknown): Promise<T>;
}

const asIs: AnswerCodec<never> = {
  store: (answer) => answer,
  load: (stored) => Promise.resolve(stored as never),
};

export class IdempotentActions {
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly logger: Logger | undefined;

  constructor(
    private readonly records: IdempotencyRecordRepository,
    options: { now?: () => Date; sleep?: (ms: number) => Promise<void>; logger?: Logger } = {},
  ) {
    this.now = options.now ?? ((): Date => new Date());
    this.sleep = options.sleep ?? ((ms): Promise<void> => new Promise((r) => setTimeout(r, ms)));
    this.logger = options.logger;
  }

  async run<T>(
    req: IdempotentRequest,
    action: () => Promise<T>,
    codec: AnswerCodec<T> = asIs as AnswerCodec<T>,
  ): Promise<T> {
    if (req.key === undefined) return action();
    if (!KEY_PATTERN.test(req.key)) {
      throw new DomainError("VALIDATION_ERROR", "invalid Idempotency-Key", {
        details: [{ field: "Idempotency-Key", message: "1-128 printable ASCII characters" }],
      });
    }
    const tenantId = req.tenantId?.toLowerCase() ?? null;
    const key = req.key;
    const fresh = (): IdempotencyRecord => {
      const at = this.now();
      return {
        _id: `${tenantId ?? "-"}|${req.subject}|${req.scope}|${key}`,
        tenantId,
        scope: req.scope,
        key,
        requestSha256: sha256Hex(JSON.stringify(req.request)),
        status: "PENDING",
        claimedUntil: new Date(at.getTime() + CLAIM_MS),
        createdAt: at,
        expireAt: new Date(at.getTime() + TTL_MS),
      };
    };
    let mine = fresh();
    let claim = await this.records.claim(mine);
    while (claim.kind === "existing") {
      const r = claim.record;
      const at = this.now();
      if (r.expireAt <= at || (r.status === "PENDING" && r.claimedUntil <= at)) {
        // Expired, or the first request died holding it: take it over (another repeat may win; then look again).
        const next = fresh();
        if (await this.records.takeOver(r, next)) return this.perform(next, action, codec);
      } else if (r.requestSha256 !== mine.requestSha256) {
        throw new DomainError(
          "IDEMPOTENCY_KEY_REUSED",
          "Idempotency-Key was already used with a different request body",
        );
      } else if (r.status === "DONE") {
        return codec.load(r.response);
      } else {
        await this.sleep(POLL_MS); // the first request is still running
      }
      const current = await this.records.get(mine._id);
      if (current === null) {
        mine = fresh();
        claim = await this.records.claim(mine);
      } else {
        claim = { kind: "existing", record: current };
      }
    }
    return this.perform(mine, action, codec);
  }

  private async perform<T>(claimed: IdempotencyRecord, action: () => Promise<T>, codec: AnswerCodec<T>): Promise<T> {
    let held = claimed;
    // Keep the claim while the action runs, so a slow action is never taken over and run twice.
    let beat = Promise.resolve();
    const timer = setInterval(() => {
      beat = beat.then(async () => {
        const until = new Date(this.now().getTime() + CLAIM_MS);
        if (await this.records.extend(held, until).catch(() => false)) held = { ...held, claimedUntil: until };
      });
    }, HEARTBEAT_MS);
    timer.unref();
    let result: T;
    try {
      result = await action();
    } catch (error) {
      clearInterval(timer);
      await beat;
      await this.records.release(held).catch((e: unknown) => {
        this.logger?.warn({ scope: held.scope, err: String(e) }, "idempotency.release_failed");
      });
      throw error;
    } finally {
      clearInterval(timer);
    }
    await beat;
    const stored = await this.records
      .complete(held, codec.store(result), new Date(this.now().getTime() + TTL_MS))
      .catch((e: unknown) => {
        this.logger?.warn({ scope: held.scope, err: String(e) }, "idempotency.complete_failed");
        return false;
      });
    if (!stored) {
      // The answer was given but not kept: a repeat after the claim lapses would run the action again.
      this.logger?.warn({ scope: held.scope }, "idempotency.answer_not_stored");
    }
    return result;
  }
}
