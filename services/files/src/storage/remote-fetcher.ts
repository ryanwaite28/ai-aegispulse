// Fetching a remote file (FR-FILE-11). The guarded GET (resolution, address pinning, the re-check on connect and the
// redirect rules) is the kit's GuardedHttpsClient; here the body is spooled to a file under the temporary directory
// while it is hashed, with a size cap and one deadline for the whole exchange.
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DomainError } from "@aegispulse/ts-platform/errors";
import { GuardedHttpsClient, type Transport } from "@aegispulse/ts-platform/remote-fetch";
import { MAX_REMOTE_BYTES, mediaType, REMOTE_TIMEOUT_MS, type RemoteTarget } from "../domain/remote-fetch.js";

export interface FetchedRemoteFile {
  /** The body, in a file only this process can read. The caller removes it with `discard()`. */
  readonly path: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  /** Media type of the response's Content-Type header, lower case; empty when absent. */
  readonly contentType: string;
  /** The URL that answered (after redirects). */
  readonly url: URL;
  discard(): Promise<void>;
}

export type { Transport } from "@aegispulse/ts-platform/remote-fetch";

/** Seams for tests. Production code constructs the fetcher without options. */
export interface RemoteFetcherOptions {
  readonly resolve?: (host: string) => Promise<string[]>;
  readonly isAllowedAddress?: (address: string) => boolean;
  readonly transport?: Transport;
  readonly directory?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

const USER_AGENT = "aegispulse-files/1.0";

const unavailable = (message: string): DomainError => new DomainError("DEPENDENCY_UNAVAILABLE", message);
const tooLarge = (): DomainError => new DomainError("FILE_TOO_LARGE", "the remote file exceeds the size limit");

export class GuardedRemoteFetcher {
  private readonly client: GuardedHttpsClient;
  private readonly directory: string;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;

  constructor(options: RemoteFetcherOptions = {}) {
    this.client = new GuardedHttpsClient({
      userAgent: USER_AGENT,
      resolve: options.resolve,
      isAllowedAddress: options.isAllowedAddress,
      transport: options.transport,
    });
    this.directory = options.directory ?? tmpdir();
    this.timeoutMs = options.timeoutMs ?? REMOTE_TIMEOUT_MS;
    this.maxBytes = options.maxBytes ?? MAX_REMOTE_BYTES;
  }

  async fetch(url: string, allowedHosts: readonly string[]): Promise<FetchedRemoteFile> {
    const deadline = AbortSignal.timeout(this.timeoutMs);
    try {
      const { target, response } = await this.client.get(url, allowedHosts, { signal: deadline });
      if (response.statusCode !== 200) {
        response.destroy();
        throw unavailable("the remote host did not return the file");
      }
      return await this.spool(target, response, deadline);
    } catch (error: unknown) {
      if (error instanceof DomainError) throw error;
      if (deadline.aborted) throw unavailable("the remote file was not received in time");
      // DNS, TCP and TLS failures (a certificate that does not verify among them). No detail: it could name the URL.
      throw unavailable("the remote file could not be fetched");
    }
  }

  private async spool(
    target: RemoteTarget,
    response: IncomingMessage,
    signal: AbortSignal,
  ): Promise<FetchedRemoteFile> {
    const declared = Number(response.headers["content-length"] ?? "0");
    if (Number.isFinite(declared) && declared > this.maxBytes) {
      response.destroy();
      throw tooLarge();
    }
    const path = join(this.directory, `remote-${randomUUID()}`);
    const hash = createHash("sha256");
    let sizeBytes = 0;
    const maxBytes = this.maxBytes;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        sizeBytes += chunk.length;
        if (sizeBytes > maxBytes) {
          done(tooLarge());
          return;
        }
        hash.update(chunk);
        done(null, chunk);
      },
    });
    try {
      await pipeline(response, meter, createWriteStream(path, { flags: "wx", mode: 0o600 }), { signal });
      if (sizeBytes === 0) {
        throw new DomainError("VALIDATION_ERROR", "the remote file is empty", {
          details: [{ field: "url", message: "EMPTY_FILE" }],
        });
      }
    } catch (error: unknown) {
      await rm(path, { force: true });
      throw error;
    }
    return {
      path,
      sizeBytes,
      sha256: hash.digest("hex"),
      contentType: mediaType(response.headers["content-type"]),
      url: target.url,
      discard: () => rm(path, { force: true }),
    };
  }
}
