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
}
