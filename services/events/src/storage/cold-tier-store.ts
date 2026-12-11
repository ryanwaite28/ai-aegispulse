// The cold tier in the archive bucket (FR-EVT-07 part 2, §7 `aegispulse-{env}-archive`): rows → Parquet (zstd)
// through Apache Arrow and parquet-wasm, then one PutObject with the `events` identity. Outbound transport only.
import { createHash } from "node:crypto";
import { PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import {
  Int32,
  Table as ArrowTable,
  tableToIPC,
  TimestampMillisecond,
  Utf8,
  vectorFromArray,
  type Vector,
} from "apache-arrow";
import { Compression, Table, writeParquet, WriterPropertiesBuilder } from "parquet-wasm";
import type { ColdTierRow } from "../domain/cold-tier.js";
import type { ColdTierPort } from "../service/cold-tier.service.js";

const COLUMNS: readonly (keyof ColdTierRow)[] = [
  "tenantId",
  "eventId",
  "correlationId",
  "causationId",
  "eventType",
  "source",
  "producer",
  "exchange",
  "routingKey",
  "schemaVersion",
  "tier",
  "status",
  "occurredAt",
  "ingestedAt",
  "archivedAt",
  "expireAt",
  "sensitivity",
  "finalSeverity",
  "algorithmSeverity",
  "publisherStatedSeverity",
  "classificationSource",
  "ruleVersion",
  "classifierVersion",
  "revision",
  "idempotencyKey",
  "payloadSha256",
  "payload",
  "redactions",
  "statusHistory",
  "classificationHistory",
  "mentionedEntityIds",
];

const TIMESTAMPS = new Set<keyof ColdTierRow>(["occurredAt", "ingestedAt", "archivedAt", "expireAt"]);

/**
 * The rows as one Parquet file. Every column has an explicit type: UTF-8 strings (nullable), UTC timestamps in
 * milliseconds, an Int32 revision. Inferred types are not enough: a column whose values are all null becomes Arrow's
 * Null type, which parquet-wasm writes in a form polars cannot read (measured, 2026-12-11).
 */
export function toParquet(rows: readonly ColdTierRow[]): Uint8Array {
  const columns: Record<string, Vector> = {};
  for (const column of COLUMNS) {
    if (column === "revision") {
      columns[column] = vectorFromArray(
        rows.map((r) => r.revision),
        new Int32(),
      );
    } else if (TIMESTAMPS.has(column)) {
      columns[column] = vectorFromArray(
        rows.map((r) => (r[column] as Date).getTime()),
        new TimestampMillisecond("UTC"),
      );
    } else {
      columns[column] = vectorFromArray(
        rows.map((r) => r[column] as string | null),
        new Utf8(),
      );
    }
  }
  const arrow = new ArrowTable(columns);
  const table = Table.fromIPCStream(tableToIPC(arrow, "stream"));
  const props = new WriterPropertiesBuilder().setCompression(Compression.ZSTD).build();
  return writeParquet(table, props);
}

export class S3ColdTierStore implements ColdTierPort {
  constructor(
    private readonly s3: S3Client,
    private readonly bucket: string,
  ) {}

  async write(key: string, rows: readonly ColdTierRow[]): Promise<{ bytes: number; sha256: string }> {
    const body = toParquet(rows);
    const sha256 = createHash("sha256").update(body).digest("hex");
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: "application/vnd.apache.parquet",
        Metadata: { sha256, rows: String(rows.length) },
      }),
    );
    return { bytes: body.length, sha256 };
  }
}
