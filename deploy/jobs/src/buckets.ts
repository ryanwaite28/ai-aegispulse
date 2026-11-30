// Creates the environment's buckets and enables versioning on raw/backups (PROJECT.md §5.6, §7.8). Idempotent.
// Replaces deploy/compose/init/objectstore/buckets.py (which installed boto3 at run time) in compose and on cluster.
// Env: S3_ENDPOINT, S3_REGION, S3_BUCKET_PREFIX (aegispulse-{local|dev|prod}), S3_ADMIN_ACCESS_KEY, S3_ADMIN_SECRET_KEY.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  CreateBucketCommand,
  PutBucketVersioningCommand,
  S3Client,
  S3ServiceException,
  type ServiceOutputTypes,
} from "@aws-sdk/client-s3";

export const BUCKET_SUFFIXES = ["raw", "quarantine", "artifacts", "archive", "analytics", "backups"] as const;
export const VERSIONED_SUFFIXES: ReadonlySet<string> = new Set(["raw", "backups"]);
const PREFIX_PATTERN = /^aegispulse-(local|dev|prod)$/;

/** The one S3 operation this job needs: sending a command. Lets unit tests supply a recording sender. */
export interface S3Sender {
  send(command: CreateBucketCommand | PutBucketVersioningCommand): Promise<ServiceOutputTypes>;
}

export type BucketOutcome = { bucket: string; created: boolean; versioned: boolean };

export async function ensureBuckets(s3: S3Sender, prefix: string): Promise<BucketOutcome[]> {
  if (!PREFIX_PATTERN.test(prefix)) throw new Error(`S3_BUCKET_PREFIX must match ${PREFIX_PATTERN.source}`);
  const outcomes: BucketOutcome[] = [];
  for (const suffix of BUCKET_SUFFIXES) {
    const bucket = `${prefix}-${suffix}`;
    let created = true;
    try {
      await s3.send(new CreateBucketCommand({ Bucket: bucket }));
    } catch (error: unknown) {
      const name = error instanceof S3ServiceException ? error.name : (error as { name?: string }).name;
      if (name !== "BucketAlreadyOwnedByYou" && name !== "BucketAlreadyExists") throw error;
      created = false;
    }
    const versioned = VERSIONED_SUFFIXES.has(suffix);
    if (versioned) {
      await s3.send(new PutBucketVersioningCommand({ Bucket: bucket, VersioningConfiguration: { Status: "Enabled" } }));
    }
    outcomes.push({ bucket, created, versioned });
  }
  return outcomes;
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is required`);
  return value;
}

// Real paths on both sides: in a `pnpm deploy` image the package is reached through a node_modules symlink, and a
// plain comparison would turn the run into a silent no-op (exit 0, nothing done).
const isMain = process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const client = new S3Client({
    endpoint: required("S3_ENDPOINT"),
    region: process.env["S3_REGION"] ?? "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: required("S3_ADMIN_ACCESS_KEY"), secretAccessKey: required("S3_ADMIN_SECRET_KEY") },
  });
  ensureBuckets(client, required("S3_BUCKET_PREFIX"))
    .then((outcomes) => {
      for (const o of outcomes) {
        process.stdout.write(`${o.created ? "created" : "exists "} ${o.bucket}${o.versioned ? " (versioned)" : ""}\n`);
      }
      process.stdout.write("buckets: done\n");
      client.destroy();
    })
    .catch((error: unknown) => {
      process.stderr.write(`buckets: FAILED ${error instanceof Error ? error.message : String(error)}\n`);
      client.destroy();
      process.exit(1);
    });
}
