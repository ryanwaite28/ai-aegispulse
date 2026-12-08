// The guarded GET (FR-FILE-11, FR-CON-02; the rules are in rules.ts). One request per hop over TLS:
// - the name is resolved here, every answer must be public, and the connection is pinned to the first answer, so the
//   address that was checked is the address that is dialled (no second resolution to rebind);
// - the peer address is checked again once the socket is connected, before the request is written;
// - redirects are not followed by the HTTP client: each Location is validated as a new target, at most three times;
// - nothing of the caller is forwarded: no credentials, no cookies, a fixed set of request headers plus the few the
//   caller names (conditional-request validators). The certificate is verified by Node's defaults; nothing here can
//   turn that off.
// The caller owns the response: status handling, size cap and reading the body.
import { lookup as dnsLookup } from "node:dns/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { isPublicAddress, redirectTarget, RemoteFetchBlockedError, remoteTarget, type RemoteTarget } from "./rules.js";

export type Transport = (options: RequestOptions, onResponse: (res: IncomingMessage) => void) => ClientRequest;

/** Seams for tests. Production code constructs the client with a user agent only. */
export interface GuardedClientOptions {
  readonly userAgent: string;
  readonly resolve?: ((host: string) => Promise<string[]>) | undefined;
  readonly isAllowedAddress?: ((address: string) => boolean) | undefined;
  readonly transport?: Transport | undefined;
}

export interface GuardedResponse {
  /** The target that answered (after redirects). */
  readonly target: RemoteTarget;
  /** The first response that is not a redirect. The caller consumes or destroys it. */
  readonly response: IncomingMessage;
}

/** Request headers a caller may add. Anything else would let a caller forward credentials or cookies. */
const CALLER_HEADERS = new Set(["accept", "if-none-match", "if-modified-since"]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

async function resolveAll(host: string): Promise<string[]> {
  return (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address);
}

export class GuardedHttpsClient {
  private readonly userAgent: string;
  private readonly resolve: (host: string) => Promise<string[]>;
  private readonly isAllowedAddress: (address: string) => boolean;
  private readonly transport: Transport;

  constructor(options: GuardedClientOptions) {
    this.userAgent = options.userAgent;
    this.resolve = options.resolve ?? resolveAll;
    this.isAllowedAddress = options.isAllowedAddress ?? isPublicAddress;
    this.transport = options.transport ?? httpsRequest;
  }

  /**
   * GET `url`, following at most three redirects inside `allowedHosts`. Throws RemoteFetchBlockedError when the guard
   * refuses a target or an address; DNS, TCP and TLS failures and the abort of `signal` are thrown as they come.
   */
  async get(
    url: string,
    allowedHosts: readonly string[],
    options: { readonly signal: AbortSignal; readonly headers?: Readonly<Record<string, string>> | undefined },
  ): Promise<GuardedResponse> {
    const extra: Record<string, string> = {};
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      if (CALLER_HEADERS.has(name.toLowerCase())) extra[name.toLowerCase()] = value;
    }
    let target = remoteTarget(url, allowedHosts);
    for (let hop = 0; ; hop++) {
      const response = await this.request(target, extra, options.signal);
      if (!REDIRECTS.has(response.statusCode ?? 0)) return { target, response };
      response.destroy();
      target = redirectTarget(target, response.headers.location, hop + 1, allowedHosts);
    }
  }

  private async request(
    target: RemoteTarget,
    extra: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<IncomingMessage> {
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
          headers: {
            accept: "*/*",
            ...extra,
            host: target.host,
            "accept-encoding": "identity",
            "user-agent": this.userAgent,
          },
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
}
