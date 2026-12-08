// registerRemoteFile (FR-FILE-11; spec FR-WHK-06-FR-FILE-11-remote-attachments): a remote attachment or connector
// document is fetched under the SSRF guard and enters the lifecycle at UPLOADED, from where validation, scanning and
// extraction treat it like any uploaded file.
//
// Order: SERVICE principal → the URL against the rules (cheap refusal, before anything is resolved) → tenant ACTIVE →
// guarded fetch to a spool file (hash, size) → content type on the allowlist → object to the raw bucket →
// [tenant TX: Idempotency-Key → storage quota → row + UPLOADED + outbox(file.uploaded, file.status.changed)].
// The object is written before the transaction, like a webhook body; when the transaction does not commit the object
// is removed. The spool file is removed on every path.
import { randomUUID } from "node:crypto";
import type { Principal } from "@aegispulse/ts-platform/auth";
import { DomainError } from "@aegispulse/ts-platform/errors";
import type { IdempotencyRepository } from "@aegispulse/ts-platform/idempotency";
import { sha256Hex } from "@aegispulse/ts-platform/idempotency";
import type { Logger } from "@aegispulse/ts-platform/logging";
import { withTenantTransaction, type OutboxRepository, type SqlPool } from "@aegispulse/ts-platform/outbox";
import {
  checkContentType,
  rawObjectKey,
  sanitizeFilename,
  STORAGE_QUOTA_BYTES,
  type ContentType,
} from "../domain/file.js";
import { filenameFromUrl, remoteTarget, storedSourceUrl } from "../domain/remote-fetch.js";
import type { FileRecord, FilesRepository } from "../db/files.repository.js";
import { fileStatusChanged, fileUploaded } from "./events.js";
import { correlationId, type TenantStatusPort } from "./file-upload.service.js";

export interface FetchedFile {
  readonly path: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly contentType: string;
  readonly url: URL;
  discard(): Promise<void>;
}
/** The guarded fetch (storage/remote-fetcher.ts). Refusals are DomainErrors with a fixed reason. */
export interface RemoteFetchPort {
  fetch(url: string, allowedHosts: readonly string[]): Promise<FetchedFile>;
}
export interface RemoteObjectStore {
  readonly bucket: string;
  putFile(key: string, path: string, sizeBytes: number, contentType: ContentType): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface RegisterRemoteFileInput {
  readonly tenantId: string;
  readonly url: string;
  readonly sourceType: "WEBHOOK_ATTACHMENT" | "CONNECTOR_FETCH";
  readonly allowedHosts: readonly string[];
  readonly filename?: string | undefined;
  readonly contentType?: string | undefined;
}

export interface FileRemoteDeps {
  readonly pool: SqlPool;
  readonly files: FilesRepository;
  readonly outbox: OutboxRepository;
  readonly idempotency: IdempotencyRepository;
  readonly fetcher: RemoteFetchPort;
  readonly objects: RemoteObjectStore;
  readonly tenants: TenantStatusPort;
  readonly version: string;
  readonly logger: Logger;
  readonly now?: () => Date;
  /** Fetches in flight at once. The spool directory holds 256 Mi and one file may take 64 MiB. */
  readonly concurrency?: number;
}

export const REMOTE_FETCH_CONCURRENCY = 2;

export class FileRemoteService {
  private readonly now: () => Date;
  private readonly limit: number;
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly deps: FileRemoteDeps) {
    this.now = deps.now ?? ((): Date => new Date());
    this.limit = deps.concurrency ?? REMOTE_FETCH_CONCURRENCY;
  }

  async registerRemoteFile(
    principal: Principal,
    idempotencyKey: string | undefined,
    input: RegisterRemoteFileInput,
  ): Promise<FileRecord> {
    if (principal.kind !== "service") throw new DomainError("FORBIDDEN", "this action is for internal services only");
    const actor = `service:${principal.clientId}`;
    const target = remoteTarget(input.url, input.allowedHosts);
    if (input.contentType !== undefined) checkContentType(input.contentType);
    if ((await this.deps.tenants.status(input.tenantId)) !== "ACTIVE") {
      throw new DomainError("TENANT_SUSPENDED", "the tenant is not active");
    }
    await this.acquire();
    try {
      const fetched = await this.deps.fetcher.fetch(input.url, input.allowedHosts);
      try {
        return await this.store(actor, idempotencyKey, input, fetched, target.host);
      } finally {
        await fetched.discard();
      }
    } finally {
      this.release();
    }
  }

  private async store(
    actor: string,
    idempotencyKey: string | undefined,
    input: RegisterRemoteFileInput,
    fetched: FetchedFile,
    requestedHost: string,
  ): Promise<FileRecord> {
    // The descriptor's type when it gave one, else what the server declared. The bytes are checked against it later,
    // by validation (FR-FILE-05), as for every upload.
    const contentType = input.contentType ?? fetched.contentType;
    checkContentType(contentType);
    const tenantId = input.tenantId;
    const fileId = randomUUID();
    const storageKey = rawObjectKey(tenantId, fileId, this.now());
    await this.deps.objects.putFile(storageKey, fetched.path, fetched.sizeBytes, contentType);
    const idem =
      idempotencyKey === undefined
        ? undefined
        : {
            tenantId,
            scope: "registerRemoteFile",
            key: idempotencyKey,
            requestSha256: sha256Hex(JSON.stringify(input)),
          };
    let committed = false;
    try {
      const outcome = await withTenantTransaction(this.deps.pool, tenantId, async (tx) => {
        if (idem !== undefined) {
          const decision = await this.deps.idempotency.begin(tx, idem);
          if (decision.kind === "replay") return { file: decision.body as FileRecord, created: false };
        }
        if ((await this.deps.files.storedBytes(tx)) + fetched.sizeBytes > STORAGE_QUOTA_BYTES) {
          throw new DomainError("STORAGE_QUOTA_EXCEEDED", "the tenant's storage quota is exhausted");
        }
        const inserted = await this.deps.files.insert(
          tx,
          {
            id: fileId,
            tenantId,
            uploadedBy: null,
            filename: sanitizeFilename(input.filename ?? filenameFromUrl(fetched.url)),
            storageBucket: this.deps.objects.bucket,
            storageKey,
            contentType,
            sizeBytes: fetched.sizeBytes,
            sha256: fetched.sha256,
            sourceType: input.sourceType,
            purpose: "OTHER",
            relatedEntityIds: [],
            correlationId: correlationId(),
            sourceUrl: storedSourceUrl(fetched.url),
          },
          actor,
        );
        const uploaded = await this.deps.files.transition(tx, tenantId, {
          fileId,
          expectedVersion: inserted.version,
          from: "INITIATED",
          to: "UPLOADED",
          reason: null,
          actor,
          eventId: null,
        });
        if (uploaded === undefined) throw new DomainError("CONFLICT", "the file changed while it was registered");
        await this.deps.outbox.enqueue(tx, fileUploaded(this.deps.version, uploaded));
        await this.deps.outbox.enqueue(tx, fileStatusChanged(this.deps.version, uploaded, "INITIATED", null));
        if (idem !== undefined) await this.deps.idempotency.complete(tx, idem, 201, uploaded);
        return { file: uploaded, created: true };
      });
      committed = outcome.created;
      if (outcome.created) {
        // The host only: a path or query can carry a token.
        this.deps.logger.info(
          {
            tenantId,
            fileId,
            sourceType: input.sourceType,
            host: requestedHost,
            sizeBytes: fetched.sizeBytes,
            contentType,
          },
          "file.remote.registered",
        );
      }
      return outcome.file;
    } finally {
      // A replay, a quota refusal or a failed commit leaves an object no row points to.
      if (!committed) await this.deps.objects.delete(storageKey).catch(() => undefined);
    }
  }

  private async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve)); // the slot is handed over by release()
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next === undefined) this.active -= 1;
    else next();
  }
}
