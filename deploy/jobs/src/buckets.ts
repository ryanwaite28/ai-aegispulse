// Creates the environment's buckets, enables versioning on raw/backups and puts the §5.6 lifecycle rules (PROJECT.md
// §5.6, §7.8; enforced by the object store's lifecycle worker, ADR-0030). Idempotent.
// Replaces deploy/compose/init/objectstore/buckets.py (which installed boto3 at run time) in compose and on cluster.
// Env: S3_ENDPOINT, S3_REGION, S3_BUCKET_PREFIX (aegispulse-{local|dev|prod}), S3_ADMIN_ACCESS_KEY, S3_ADMIN_SECRET_KEY.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  CreateBucketCommand,
  PutBucketLifecycleConfigurationCommand,
  PutBucketVersioningCommand,
  S3Client,
  S3ServiceException,
  type ServiceOutputTypes,
} from "@aws-sdk/client-s3";

export const BUCKET_SUFFIXES = ["raw", "quarantine", "artifacts", "archive", "analytics", "backups"] as const;
export const VERSIONED_SUFFIXES: ReadonlySet<string> = new Set(["raw", "backups"]);
/** §5.6 / §7.8: quarantined files expire 30 days after the move. No other bucket has a lifecycle rule (no `tmp/`
 * prefix exists, §7.8). A put replaces the bucket's whole configuration, so a re-run converges to exactly this rule. */
export const QUARANTINE_EXPIRY_DAYS = 30;
export const LIFECYCLE_RULES: Readonly<Record<string, { id: string; prefix: string; days: number }>> = {
  quarantine: { id: "quarantine-expiry", prefix: "quarantine/", days: QUARANTINE_EXPIRY_DAYS },
};
const PREFIX_PATTERN = /^aegispulse-(local|dev|prod)$/;

/** The one S3 operation this job needs: sending a command. Lets unit tests supply a recording sender. */
export interface S3Sender {
  send(
    command: CreateBucketCommand | PutBucketVersioningCommand | PutBucketLifecycleConfigurationCommand,
  ): Promise<ServiceOutputTypes>;
}

export type BucketOutcome = { bucket: string; created: boolean; versioned: boolean; expiryDays?: number };

/** Creates the bucket; false when it already exists (re-runs are not errors). */
async function create(s3: S3Sender, bucket: string): Promise<boolean> {
  try {
    await s3.send(new CreateBucketCommand({ Bucket: bucket }));
    return true;
  } catch (error: unknown) {
    const name = error instanceof S3ServiceException ? error.name : (error as { name?: string }).name;
    if (name !== "BucketAlreadyOwnedByYou" && name !== "BucketAlreadyExists") throw error;
    return false;
  }
}

/** Puts the suffix's lifecycle rule, if it has one; the expiry in days, or undefined. */
async function putLifecycle(s3: S3Sender, bucket: string, suffix: string): Promise<number | undefined> {
  const rule = LIFECYCLE_RULES[suffix];
  if (rule === undefined) return undefined;
  const Rules = [
    { ID: rule.id, Status: "Enabled" as const, Filter: { Prefix: rule.prefix }, Expiration: { Days: rule.days } },
  ];
  await s3.send(new PutBucketLifecycleConfigurationCommand({ Bucket: bucket, LifecycleConfiguration: { Rules } }));
  return rule.days;
}

export async function ensureBuckets(s3: S3Sender, prefix: string): Promise<BucketOutcome[]> {
  if (!PREFIX_PATTERN.test(prefix)) throw new Error(`S3_BUCKET_PREFIX must match ${PREFIX_PATTERN.source}`);
  const outcomes: BucketOutcome[] = [];
  for (const suffix of BUCKET_SUFFIXES) {
    const bucket = `${prefix}-${suffix}`;
    const created = await create(s3, bucket);
    const versioned = VERSIONED_SUFFIXES.has(suffix);
    if (versioned) {
      await s3.send(new PutBucketVersioningCommand({ Bucket: bucket, VersioningConfiguration: { Status: "Enabled" } }));
    }
    const expiryDays = await putLifecycle(s3, bucket, suffix);
    outcomes.push(
      expiryDays === undefined ? { bucket, created, versioned } : { bucket, created, versioned, expiryDays },
    );
  }
  return outcomes;
}

/** One line per bucket for the Job's log. */
export function describe(o: BucketOutcome): string {
  const notes: string[] = [];
  if (o.versioned) notes.push("(versioned)");
  if (o.expiryDays !== undefined) notes.push("(expires after " + String(o.expiryDays) + " d)");
  return [o.created ? "created" : "exists ", o.bucket, ...notes].join(" ");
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
        process.stdout.write(`${describe(o)}\n`);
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
