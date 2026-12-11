// Mongo replay_jobs (§7, FR-RPL-01/04). Every query names its tenant.
import type { Collection, Db } from "mongodb";
import type { ReplayFilterInput, ReplayStatus } from "../domain/replay.js";

export interface ReplayJob {
  jobId: string;
  tenantId: string;
  requestedBy: string;
  filter: ReplayFilterInput;
  target: string;
  reason: string;
  dryRun: boolean;
  maxEvents: number;
  status: ReplayStatus;
  matchedCount: number;
  publishedCount: number;
  lastCheckpoint: { occurredAt: Date; eventId: string } | null;
  generation: number;
  /** Set when a RUNNING job is cancelled: the runner stops at its next checkpoint (FR-RPL-04). */
  cancelRequested: boolean;
  /** The runner holding the job and until when; a lapsed lease lets another runner resume it (FR-RPL-02). */
  leaseOwner?: string | null;
  leaseUntil?: Date | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  error: string | null;
}

export class ReplayJobRepository {
  private readonly col: Collection<ReplayJob>;

  constructor(db: Db) {
    this.col = db.collection<ReplayJob>("replay_jobs");
  }

  async insert(job: ReplayJob): Promise<void> {
    await this.col.insertOne({ ...job });
  }

  async get(tenantId: string, jobId: string): Promise<ReplayJob | null> {
    return this.col.findOne({ tenantId, jobId }, { projection: { _id: 0 } });
  }

  /** PENDING ends at once; RUNNING is asked to stop at its next checkpoint. Returns the job as it is afterwards. */
  async cancel(tenantId: string, jobId: string, at: Date): Promise<ReplayJob | null> {
    await this.col.updateOne(
      { tenantId, jobId, status: "PENDING" },
      { $set: { status: "CANCELLED", finishedAt: at, cancelRequested: true } },
    );
    await this.col.updateOne({ tenantId, jobId, status: "RUNNING" }, { $set: { cancelRequested: true } });
    return this.get(tenantId, jobId);
  }

  /**
   * FR-RPL-02: the oldest job a runner may take: PENDING, or RUNNING with a lapsed lease (its runner died), not dry
   * runs. Taken atomically for `leaseMs`.
   */
  async claim(owner: string, now: Date, leaseMs: number): Promise<ReplayJob | null> {
    return this.col.findOneAndUpdate(
      {
        dryRun: false,
        $or: [{ status: "PENDING" }, { status: "RUNNING", leaseUntil: { $lt: now } }],
      },
      [
        {
          $set: {
            status: "RUNNING",
            leaseOwner: owner,
            leaseUntil: new Date(now.getTime() + leaseMs),
            startedAt: { $ifNull: ["$startedAt", now] },
          },
        },
      ],
      { sort: { createdAt: 1 }, returnDocument: "after", projection: { _id: 0 } },
    );
  }

  /** Progress and a renewed lease, while this runner still holds the job. Returns the job, or null if it was taken. */
  async checkpoint(
    jobId: string,
    owner: string,
    progress: { publishedCount: number; lastCheckpoint: { occurredAt: Date; eventId: string } | null },
    leaseUntil: Date,
  ): Promise<ReplayJob | null> {
    return this.col.findOneAndUpdate(
      { jobId, status: "RUNNING", leaseOwner: owner },
      { $set: { ...progress, leaseUntil } },
      { returnDocument: "after", projection: { _id: 0 } },
    );
  }

  async finish(
    jobId: string,
    owner: string,
    status: "COMPLETED" | "CANCELLED" | "FAILED",
    at: Date,
    error: string | null,
  ): Promise<ReplayJob | null> {
    return this.col.findOneAndUpdate(
      { jobId, status: "RUNNING", leaseOwner: owner },
      { $set: { status, finishedAt: at, error, leaseOwner: null, leaseUntil: null } },
      { returnDocument: "after", projection: { _id: 0 } },
    );
  }
}
