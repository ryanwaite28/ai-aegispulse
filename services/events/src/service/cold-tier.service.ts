// Cold-tier export (FR-EVT-07 part 2; spec FR-EVT-07-cold-tier), the `events.purgeRetention` action: monthly, the
// scheduler's SERVICE token. Archived events of both tiers whose expireAt falls within the next 45 days and that are
// not ARCHIVED yet are written to Parquet in the archive bucket, one file per tenant and month of occurrence, and only
// then marked ARCHIVED. The TTL index still removes them from MongoDB at expiry; the cold tier keeps them.
// A crash between the upload and the marking exports those events again on the next run (in another file): the
// export is at-least-once, never lossy.
import type { Principal } from "@aegispulse/ts-platform/auth";
import { DomainError } from "@aegispulse/ts-platform/errors";
import type { Logger } from "@aegispulse/ts-platform/logging";
import type { ArchiveRepository } from "../db/archive.repository.js";
import {
  coldTierKey,
  coldTierRow,
  exportHorizon,
  groupForExport,
  MAX_BATCHES_PER_RUN,
  MAX_ROWS_PER_FILE,
  type ColdTierRow,
} from "../domain/cold-tier.js";

/** The archive bucket (implemented in storage/cold-tier-store.ts). */
export interface ColdTierPort {
  write(key: string, rows: readonly ColdTierRow[]): Promise<{ bytes: number; sha256: string }>;
}

export interface ColdTierDeps {
  readonly archive: ArchiveRepository;
  readonly store: ColdTierPort;
  readonly logger: Logger;
  readonly now?: () => Date;
}

export interface JobRunSummary {
  readonly processedCount: number;
  readonly failedCount: number;
  readonly startedAt: string;
  readonly finishedAt: string;
}

export class ColdTierService {
  private readonly now: () => Date;

  constructor(private readonly deps: ColdTierDeps) {
    this.now = deps.now ?? ((): Date => new Date());
  }

  async purgeRetention(principal: Principal): Promise<JobRunSummary> {
    if (principal.kind !== "service") throw new DomainError("FORBIDDEN", "purgeRetention is a scheduled action");
    const startedAt = this.now();
    const horizon = exportHorizon(startedAt);
    // Part names are unique per run: a re-export never overwrites an earlier file.
    const run = startedAt.toISOString().replace(/[-:]/g, "").slice(0, 15);
    let exported = 0;
    let failed = 0;
    let files = 0;
    for (const tier of ["standard", "restricted"] as const) {
      for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch++) {
        const events = await this.deps.archive.nearingExpiry(tier, horizon, MAX_ROWS_PER_FILE);
        if (events.length === 0) break;
        let progressed = false;
        for (const [group, members] of groupForExport(events)) {
          const [tenantId = "", month = ""] = group.split("|");
          const key = coldTierKey(tenantId, month, `${run}-${tier}-${String(++files)}`);
          try {
            const written = await this.deps.store.write(
              key,
              members.map((e) => coldTierRow(e, tier)),
            );
            await this.deps.archive.markArchived(
              tier,
              tenantId,
              members.map((e) => e.eventId),
              this.now(),
            );
            exported += members.length;
            progressed = true;
            this.deps.logger.info(
              { tenantId, month, tier, rows: members.length, bytes: written.bytes, sha256: written.sha256, key },
              "events.cold_tier.exported",
            );
          } catch (error: unknown) {
            failed += members.length;
            this.deps.logger.error(
              { tenantId, month, tier, rows: members.length, err: error },
              "events.cold_tier.failed",
            );
          }
        }
        // A batch where every file failed would be read again unchanged: stop instead of looping.
        if (!progressed) break;
      }
    }
    const finishedAt = this.now();
    this.deps.logger.info({ exported, failed, files, horizon: horizon.toISOString() }, "events.cold_tier.run");
    return {
      processedCount: exported,
      failedCount: failed,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
    };
  }
}
