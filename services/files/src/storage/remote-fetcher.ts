// The guarded fetch of FR-FILE-11 (the rules are in domain/remote-fetch.ts). One GET per hop over TLS:
// - the name is resolved here, every answer must be public, and the connection is pinned to the first answer, so the
//   address that was checked is the address that is dialled (no second resolution to rebind);
// - the peer address is checked again once the socket is connected, before the request is written;
// - redirects are not followed by the client: each Location is validated as a new target, at most three times;
// - nothing of the caller is forwarded: no credentials, no cookies, a fixed set of request headers;
// - the body is spooled to a file under the temporary directory while it is hashed, with a size cap and one deadline
//   for the whole exchange. The certificate is verified by Node's defaults; nothing here can turn that off.
import { createHash, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DomainError } from "@aegispulse/ts-platform/errors";
import {
  isPublicAddress,
  MAX_REMOTE_BYTES,
  mediaType,
  redirectTarget,
  REMOTE_TIMEOUT_MS,
  RemoteFetchBlockedError,
  remoteTarget,
  type RemoteTarget,
} from "../domain/remote-fetch.js";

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

export type Transport = (options: RequestOptions, onResponse: (res: IncomingMessage) => void) => ClientRequest;

/** Seams for tests. Production code constructs the fetcher without options. */
export interface RemoteFetcherOptions {
  readonly resolve?: (host: string) => Promise<string[]>;
  readonly isAllowedAddress?: (address: string) => boolean;
  readonly transport?: Transport;
  readonly directory?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const USER_AGENT = "aegispulse-files/1.0";

async function resolveAll(host: string): Promise<string[]> {
  return (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address);
}

const unavailable = (message: string): DomainError => new DomainError("DEPENDENCY_UNAVAILABLE", message);
const tooLarge = (): DomainError => new DomainError("FILE_TOO_LARGE", "the remote file exceeds the size limit");

export class GuardedRemoteFetcher {
  private readonly resolve: (host: string) => Promise<string[]>;
  private readonly isAllowedAddress: (address: string) => boolean;
  private readonly transport: Transport;
  private readonly directory: string;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;

  constructor(options: RemoteFetcherOptions = {}) {
    this.resolve = options.resolve ?? resolveAll;
    this.isAllowedAddress = options.isAllowedAddress ?? isPublicAddress;
    this.transport = options.transport ?? httpsRequest;
    this.directory = options.directory ?? tmpdir();
    this.timeoutMs = options.timeoutMs ?? REMOTE_TIMEOUT_MS;
    this.maxBytes = options.maxBytes ?? MAX_REMOTE_BYTES;
  }

  async fetch(url: string, allowedHosts: readonly string[]): Promise<FetchedRemoteFile> {
    const deadline = AbortSignal.timeout(this.timeoutMs);
    try {
      let target = remoteTarget(url, allowedHosts);
      for (let hop = 0; ; hop++) {
        const response = await this.get(target, deadline);
        const status = response.statusCode ?? 0;
        if (REDIRECTS.has(status)) {
          response.destroy();
          target = redirectTarget(target, response.headers.location, hop + 1, allowedHosts);
          continue;
        }
        if (status !== 200) {
          response.destroy();
          throw unavailable("the remote host did not return the file");
        }
        return await this.spool(target, response, deadline);
      }
    } catch (error: unknown) {
      if (error instanceof DomainError) throw error;
      if (deadline.aborted) throw unavailable("the remote file was not received in time");
      // DNS, TCP and TLS failures (a certificate that does not verify among them). No detail: it could name the URL.
      throw unavailable("the remote file could not be fetched");
    }
  }

  private async get(target: RemoteTarget, signal: AbortSignal): Promise<IncomingMessage> {
    const addresses = await this.resolve(target.host);
    if (addresses.length === 0 || !addresses.every((a) => this.isAllowedAddress(a))) {
      throw new RemoteFetchBlockedError("ADDRESS_NOT_PUBLIC");
    }
    const pinned = addresses[0] as string;
    const family = isIP(pinned);
    const lookup: LookupFunction = (_hostname, options, callback) => {
      if (options.all === true) callback(null, [{ address: pinned, family }]);
      else callback(null, pinned, family);
    };
    return new Promise<IncomingMessage>((resolve, reject) => {
      const request = this.transport(
        {
          protocol: "https:",
          host: target.host,
          servername: target.host,
          port: 443,
          method: "GET",
          path: `${target.url.pathname}${target.url.search}`,
          headers: { host: target.host, accept: "*/*", "accept-encoding": "identity", "user-agent": USER_AGENT },
          agent: false,
          lookup,
          signal,
        },
        resolve,
      );
      request.once("socket", (socket) => {
        const recheck = (): void => {
          const peer = socket.remoteAddress;
          if (peer === undefined || !this.isAllowedAddress(peer)) {
            request.destroy(new RemoteFetchBlockedError("ADDRESS_NOT_PUBLIC"));
          }
        };
        if (socket.connecting) socket.once("connect", recheck);
        else recheck();
      });
      request.once("error", reject);
      request.end();
    });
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
