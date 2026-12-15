// Mongo idempotency_records (§7.6, NFR-02): the Events service's HTTP Idempotency-Key store, the counterpart of the
// PostgreSQL services' `{schema}.idempotency_records`. One record per (tenant, scope, key): the request body's SHA-256,
// the stored answer (or a reference to it) for 24 h, and while the first request runs, a short claim. _id is
// "{tenantId|-}|{caller}|{scope}|{key}".
import { MongoServerError, type Collection, type Db } from "mongodb";
// Every filter matches with $eq (CWE-943 hardening, as archiveKeyFilter): a value is never read as an operator.

export interface IdempotencyRecord {
  _id: string; // "{tenantId|-}|{caller}|{scope}|{key}"
  tenantId: string | null;
  scope: string;
  key: string;
  requestSha256: string;
  status: "PENDING" | "DONE";
  /** The stored answer, or a reference the action re-reads (DONE only). */
  response?: unknown;
  /** PENDING: until when the first request holds the key; after that a repeat takes it over. */
  claimedUntil: Date;
  createdAt: Date;
  expireAt: Date;
}

export type ClaimResult =
  { readonly kind: "claimed" } | { readonly kind: "existing"; readonly record: IdempotencyRecord };

const DUPLICATE_KEY = 11000;

export class IdempotencyRecordRepository {
  private readonly col: Collection<IdempotencyRecord>;

  constructor(db: Db) {
    this.col = db.collection<IdempotencyRecord>("idempotency_records");
  }

  /** Inserts a PENDING claim; when the key exists, returns the record as it is. */
  async claim(record: IdempotencyRecord): Promise<ClaimResult> {
    try {
      await this.col.insertOne(record);
      return { kind: "claimed" };
    } catch (error) {
      if (!(error instanceof MongoServerError) || error.code !== DUPLICATE_KEY) throw error;
    }
    const existing = await this.col.findOne({ _id: { $eq: record._id } });
    // Gone between the insert and the read (released, or expired by the TTL monitor): claim it again.
    if (existing === null) return this.claim(record);
    return { kind: "existing", record: existing };
  }

  /** Takes over a lapsed or expired claim; false when another request took it first. */
  async takeOver(previous: IdempotencyRecord, next: IdempotencyRecord): Promise<boolean> {
    const r = await this.col.replaceOne(
      { _id: { $eq: previous._id }, status: previous.status, claimedUntil: { $eq: previous.claimedUntil } },
      next,
    );
    return r.modifiedCount === 1;
  }

  async get(id: string): Promise<IdempotencyRecord | null> {
    return this.col.findOne({ _id: { $eq: id } });
  }

  /** Only the holder's own claim (matched by its claimedUntil) is extended, completed or released. */
  async extend(claim: IdempotencyRecord, until: Date): Promise<boolean> {
    const r = await this.col.updateOne(
      { _id: { $eq: claim._id }, status: "PENDING", claimedUntil: { $eq: claim.claimedUntil } },
      { $set: { claimedUntil: until } },
    );
    return r.modifiedCount === 1;
  }

  /** false when the claim was no longer this holder's (the answer is then not stored). */
  async complete(claim: IdempotencyRecord, response: unknown, expireAt: Date): Promise<boolean> {
    const r = await this.col.updateOne(
      { _id: { $eq: claim._id }, status: "PENDING", claimedUntil: { $eq: claim.claimedUntil } },
      { $set: { status: "DONE", response, expireAt } },
      { ignoreUndefined: true },
    );
    return r.modifiedCount === 1;
  }

  /** The first request failed: nothing is stored, so the key is free again (as a rolled-back PostgreSQL claim). */
  async release(claim: IdempotencyRecord): Promise<void> {
    await this.col.deleteOne({ _id: { $eq: claim._id }, status: "PENDING", claimedUntil: { $eq: claim.claimedUntil } });
  }
}
