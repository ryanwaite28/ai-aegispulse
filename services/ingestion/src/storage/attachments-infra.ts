// Infrastructure adapters for the attachment use case's ports (FR-WHK-06): the stored raw body, read with the
// ingestion identity under its own prefix, and files.registerRemoteFile with ingestion's SERVICE token (§5.7.4).
import { GetObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { HttpStatusError, type InternalServiceClient } from "@aegispulse/ts-platform/http-client";
import type {
  RawBodyReader,
  RemoteFileRequest,
  RemoteFilesPort,
} from "../service/orchestrators/process-delivery-attachments.usecase.js";

/** The gateway accepts webhook bodies up to 1 MiB (FR-WHK-02); nothing larger was ever stored by this service. */
const MAX_RAW_BYTES = 1024 * 1024;

export class S3RawBodyReader implements RawBodyReader {
  constructor(
    private readonly s3: S3Client,
    private readonly bucket: string,
  ) {}

  async read(key: string): Promise<Buffer> {
    if (!key.startsWith("raw/webhooks/")) throw new Error("raw bodies are read under raw/webhooks/ only");
    const object = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (object.Body === undefined || (object.ContentLength ?? 0) > MAX_RAW_BYTES) {
      throw new Error("the stored webhook body is missing or larger than a webhook body can be");
    }
    return Buffer.from(await object.Body.transformToByteArray());
  }
}

/**
 * What Files answers when a retry cannot change the outcome. Everything else it can answer (a 5xx, a timeout, 429,
 * DEPENDENCY_UNAVAILABLE for a host that did not respond) reaches the caller as an error, and the queue retries.
 */
const REFUSALS: ReadonlySet<string> = new Set([
  "VALIDATION_ERROR",
  "FILE_TOO_LARGE",
  "FILE_TYPE_NOT_ALLOWED",
  "STORAGE_QUOTA_EXCEEDED",
  "TENANT_SUSPENDED",
]);

/** A refusal's reason: Files' fixed guard code for VALIDATION_ERROR (e.g. ADDRESS_NOT_PUBLIC), else the error code. */
const GUARD_REASON = /^[A-Z][A-Z_]{2,40}$/;

export class FilesRemoteFiles implements RemoteFilesPort {
  constructor(private readonly files: InternalServiceClient<"files">) {}

  async register(request: RemoteFileRequest): Promise<{ fileId: string } | { refused: string }> {
    try {
      const file = await this.files.invoke<"registerRemoteFile", { id: string }>(
        "registerRemoteFile",
        {
          tenantId: request.tenantId,
          url: request.url,
          sourceType: "WEBHOOK_ATTACHMENT",
          allowedHosts: [...request.allowedHosts],
          filename: request.filename,
          contentType: request.contentType,
        },
        { headers: { "idempotency-key": request.idempotencyKey } },
      );
      return { fileId: file.id };
    } catch (error: unknown) {
      if (error instanceof HttpStatusError && REFUSALS.has(error.code)) {
        const detail = error.details[0]?.message;
        const guard = error.code === "VALIDATION_ERROR" && detail !== undefined && GUARD_REASON.test(detail);
        return { refused: guard ? detail : error.code };
      }
      throw error;
    }
  }
}
