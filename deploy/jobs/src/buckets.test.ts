import {
  CreateBucketCommand,
  PutBucketLifecycleConfigurationCommand,
  type PutBucketVersioningCommand,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import { describe as line, ensureBuckets, type S3Sender } from "./buckets.js";

class Recorder implements S3Sender {
  readonly calls: string[] = [];
  readonly lifecycles = new Map<string, PutBucketLifecycleConfigurationCommand["input"]>();
  constructor(private readonly existing: Set<string> = new Set()) {}
  send(
    command: CreateBucketCommand | PutBucketVersioningCommand | PutBucketLifecycleConfigurationCommand,
  ): Promise<never> {
    const bucket = command.input.Bucket ?? "";
    if (command instanceof CreateBucketCommand) {
      this.calls.push(`create ${bucket}`);
      if (this.existing.has(bucket)) {
        return Promise.reject(
          new S3ServiceException({ name: "BucketAlreadyOwnedByYou", $fault: "client", $metadata: {} }),
        );
      }
    } else if (command instanceof PutBucketLifecycleConfigurationCommand) {
      this.calls.push(`lifecycle ${bucket}`);
      this.lifecycles.set(bucket, command.input);
    } else {
      this.calls.push(`version ${bucket}`);
    }
    return Promise.resolve({ $metadata: {} } as never);
  }
}

describe("FR-FILE / §7.8 buckets job", () => {
  it("creates the six buckets for the prefix and versions raw and backups only", async () => {
    const s3 = new Recorder();
    const out = await ensureBuckets(s3, "aegispulse-dev");
    expect(out.map((o) => o.bucket)).toEqual([
      "aegispulse-dev-raw",
      "aegispulse-dev-quarantine",
      "aegispulse-dev-artifacts",
      "aegispulse-dev-archive",
      "aegispulse-dev-analytics",
      "aegispulse-dev-backups",
    ]);
    expect(s3.calls.filter((c) => c.startsWith("version"))).toEqual([
      "version aegispulse-dev-raw",
      "version aegispulse-dev-backups",
    ]);
  });

  it("is idempotent: an existing bucket is reported, not an error, and keeps versioning on", async () => {
    const s3 = new Recorder(new Set(["aegispulse-prod-raw"]));
    const out = await ensureBuckets(s3, "aegispulse-prod");
    expect(out[0]).toEqual({ bucket: "aegispulse-prod-raw", created: false, versioned: true });
    expect(s3.calls).toContain("version aegispulse-prod-raw");
  });

  it("§5.6: puts a 30-day expiry on quarantine/ in the quarantine bucket and on no other bucket", async () => {
    const s3 = new Recorder();
    const out = await ensureBuckets(s3, "aegispulse-dev");
    expect(s3.calls.filter((c) => c.startsWith("lifecycle"))).toEqual(["lifecycle aegispulse-dev-quarantine"]);
    expect(s3.lifecycles.get("aegispulse-dev-quarantine")?.LifecycleConfiguration?.Rules).toEqual([
      { ID: "quarantine-expiry", Status: "Enabled", Filter: { Prefix: "quarantine/" }, Expiration: { Days: 30 } },
    ]);
    expect(out.find((o) => o.bucket === "aegispulse-dev-quarantine")?.expiryDays).toBe(30);
    expect(out.filter((o) => o.expiryDays !== undefined)).toHaveLength(1);
    expect(out.map(line)).toContain("created aegispulse-dev-quarantine (expires after 30 d)");
    expect(out.map(line)).toContain("created aegispulse-dev-raw (versioned)");
  });

  it("§5.6: an existing quarantine bucket gets the rule again (re-runs converge)", async () => {
    const s3 = new Recorder(new Set(["aegispulse-prod-quarantine"]));
    await ensureBuckets(s3, "aegispulse-prod");
    expect(s3.calls).toContain("lifecycle aegispulse-prod-quarantine");
  });

  it("rejects a prefix outside aegispulse-{local|dev|prod} before any call (NFR-06 isolation)", async () => {
    const s3 = new Recorder();
    await expect(ensureBuckets(s3, "aegispulse-staging")).rejects.toThrow(/S3_BUCKET_PREFIX/);
    expect(s3.calls).toEqual([]);
  });

  it("propagates any other S3 error", async () => {
    const failing: S3Sender = {
      send: () => Promise.reject(new S3ServiceException({ name: "AccessDenied", $fault: "client", $metadata: {} })),
    };
    await expect(ensureBuckets(failing, "aegispulse-local")).rejects.toThrow();
  });
});
