// Fetching a feed (FR-CON-02) through the kit's guarded client: https on the connector's allowlisted host only, the
// address resolved, checked and pinned, at most three redirects inside the allowlist. A conditional request carries
// the validators of the last successful run; the body is read into memory under a size cap with one deadline for the
// whole exchange. A failure is a fixed reason code: nothing of the URL, the response or the error text is kept.
import { DomainError } from "@aegispulse/ts-platform/errors";
import {
  GuardedHttpsClient,
  RemoteFetchBlockedError,
  type GuardedClientOptions,
} from "@aegispulse/ts-platform/remote-fetch";
import { FeedFetchError, type FeedFetchPort, type FeedResult, type FeedValidators } from "../service/ports.js";

export const MAX_FEED_BYTES = 5 * 1024 * 1024; // FR-CON-02
const USER_AGENT = "aegispulse-ingestion/1.0";
const ACCEPT =
  "application/rss+xml, application/atom+xml, application/feed+json, application/json, application/xml;q=0.9, */*;q=0.5";
const MAX_VALIDATOR_LENGTH = 512;

export interface FeedFetcherOptions extends Partial<Omit<GuardedClientOptions, "userAgent">> {
  readonly timeoutMs: number;
  readonly maxBytes?: number;
}

/** A validator is echoed back to the server later: keep it only when it is a short, single-line header value. */
function validator(value: string | string[] | undefined): string | null {
  const v = Array.isArray(value) ? value[0] : value;
  return v !== undefined && v.length <= MAX_VALIDATOR_LENGTH && /^[\x20-\x7e]+$/.test(v) ? v : null;
}

export class GuardedFeedFetcher implements FeedFetchPort {
  private readonly client: GuardedHttpsClient;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;

  constructor(options: FeedFetcherOptions) {
    this.client = new GuardedHttpsClient({
      userAgent: USER_AGENT,
      resolve: options.resolve,
      isAllowedAddress: options.isAllowedAddress,
      transport: options.transport,
    });
    this.timeoutMs = options.timeoutMs;
    this.maxBytes = options.maxBytes ?? MAX_FEED_BYTES;
  }

  async fetch(url: string, allowedHosts: readonly string[], validators: FeedValidators): Promise<FeedResult> {
    const deadline = AbortSignal.timeout(this.timeoutMs);
    try {
      const { response } = await this.client.get(url, allowedHosts, {
        signal: deadline,
        headers: {
          accept: ACCEPT,
          ...(validators.etag === null ? {} : { "if-none-match": validators.etag }),
          ...(validators.lastModified === null ? {} : { "if-modified-since": validators.lastModified }),
        },
      });
      const status = response.statusCode ?? 0;
      if (status === 304) {
        response.destroy();
        return { kind: "not_modified" };
      }
      if (status !== 200) {
        response.destroy();
        throw new FeedFetchError(`HTTP_${String(status)}`);
      }
      const declared = Number(response.headers["content-length"] ?? "0");
      if (Number.isFinite(declared) && declared > this.maxBytes) {
        response.destroy();
        throw new FeedFetchError("TOO_LARGE");
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > this.maxBytes) {
          response.destroy();
          throw new FeedFetchError("TOO_LARGE");
        }
        chunks.push(chunk);
      }
      return {
        kind: "fetched",
        body: Buffer.concat(chunks).toString("utf8"),
        etag: validator(response.headers.etag),
        lastModified: validator(response.headers["last-modified"]),
      };
    } catch (error: unknown) {
      if (error instanceof FeedFetchError) throw error;
      if (error instanceof RemoteFetchBlockedError) throw new FeedFetchError(`BLOCKED_${error.reason}`);
      if (error instanceof DomainError) throw new FeedFetchError("FETCH_FAILED");
      if (deadline.aborted) throw new FeedFetchError("TIMEOUT");
      // DNS, TCP and TLS failures (a certificate that does not verify among them).
      throw new FeedFetchError("FETCH_FAILED");
    }
  }
}
