// FR-CON-02: the feed fetch through the kit's guarded client, against a local server (no network): conditional
// requests, 304, the size cap, the deadline, redirects inside the allowlist only, and fixed failure codes.
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { RequestOptions } from "node:https";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Transport } from "@aegispulse/ts-platform/remote-fetch";
import { FeedFetchError } from "../service/ports.js";
import { GuardedFeedFetcher, MAX_FEED_BYTES, type FeedFetcherOptions } from "./feed-fetcher.js";

const ALLOWED = ["feeds.example.org"];
const URL_ = "https://feeds.example.org/press.xml?x=1";
const NONE = { etag: null, lastModified: null };
const RSS = "<rss><channel><title>t</title></channel></rss>";
let server: Server;
let port: number;
let seen: { url: string; headers: IncomingMessage["headers"] }[];
let asked: RequestOptions[];
let handler: (req: IncomingMessage, res: ServerResponse) => void;

/** Plain HTTP to the local server instead of TLS to port 443; everything else is the fetcher's own request. */
const local: Transport = (options, onResponse) => {
  asked.push(options);
  const rest: RequestOptions = { ...options, port };
  delete rest.protocol;
  delete rest.servername;
  return httpRequest(rest, onResponse);
};
const fetcher = (options: Partial<FeedFetcherOptions> = {}): GuardedFeedFetcher =>
  new GuardedFeedFetcher({
    timeoutMs: 2_000,
    resolve: () => Promise.resolve(["127.0.0.1"]),
    isAllowedAddress: (address) => address === "127.0.0.1",
    transport: local,
    ...options,
  });
const reason = async (p: Promise<unknown>): Promise<string> => {
  const e = await p.then(
    () => "no error",
    (x: unknown) => x,
  );
  return e instanceof FeedFetchError ? e.reason : `other: ${String(e)}`;
};

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push({ url: req.url ?? "", headers: req.headers });
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});
beforeEach(() => {
  seen = [];
  asked = [];
  handler = (_req, res) =>
    res.writeHead(200, { etag: '"v2"', "last-modified": "Mon, 07 Dec 2026 14:30:00 GMT" }).end(RSS);
});

describe("guarded feed fetch (FR-CON-02)", () => {
  it("FR-CON-02 fetches the feed over TLS to port 443 and returns its body and validators", async () => {
    const result = await fetcher().fetch(URL_, ALLOWED, NONE);
    expect(result).toEqual({
      kind: "fetched",
      body: RSS,
      etag: '"v2"',
      lastModified: "Mon, 07 Dec 2026 14:30:00 GMT",
    });
    expect(asked[0]).toMatchObject({ protocol: "https:", host: "feeds.example.org", port: 443, method: "GET" });
    expect(seen[0]?.url).toBe("/press.xml?x=1");
    // No validators on a first fetch, and nothing of a caller: no credentials, no cookies.
    expect(Object.keys(seen[0]?.headers ?? {}).sort()).toEqual([
      "accept",
      "accept-encoding",
      "connection",
      "host",
      "user-agent",
    ]);
    expect(seen[0]?.headers["user-agent"]).toBe("aegispulse-ingestion/1.0");
  });

  it("FR-CON-02 sends the stored validators and reads 304 as nothing new", async () => {
    handler = (req, res) => {
      const unchanged = req.headers["if-none-match"] === '"v2"';
      res.writeHead(unchanged ? 304 : 200).end(unchanged ? undefined : RSS);
    };
    const validators = { etag: '"v2"', lastModified: "Mon, 07 Dec 2026 14:30:00 GMT" };
    expect(await fetcher().fetch(URL_, ALLOWED, validators)).toEqual({ kind: "not_modified" });
    expect(seen[0]?.headers).toMatchObject({
      "if-none-match": '"v2"',
      "if-modified-since": "Mon, 07 Dec 2026 14:30:00 GMT",
    });
    // A server without validators: none are stored, and none are invented.
    handler = (_req, res) => res.writeHead(200).end(RSS);
    expect(await fetcher().fetch(URL_, ALLOWED, NONE)).toMatchObject({ etag: null, lastModified: null });
    // A validator that could not be sent back safely later is not kept.
    handler = (_req, res) => res.writeHead(200, { etag: "x".repeat(600) }).end(RSS);
    expect(await fetcher().fetch(URL_, ALLOWED, NONE)).toMatchObject({ etag: null });
  });

  it.each([
    [500, "HTTP_500"],
    [503, "HTTP_503"],
    [404, "HTTP_404"],
    [401, "HTTP_401"],
    [204, "HTTP_204"],
  ])("FR-CON-04 a %i answer is the failure %s", async (status, expected) => {
    handler = (_req, res) => res.writeHead(status).end("secret detail from the server");
    expect(await reason(fetcher().fetch(URL_, ALLOWED, NONE))).toBe(expected);
  });

  it("FR-CON-02 a body over the cap is refused, by its declared length or while it is read", async () => {
    expect(MAX_FEED_BYTES).toBe(5 * 1024 * 1024);
    handler = (_req, res) => res.writeHead(200, { "content-length": "9999999" }).end();
    expect(await reason(fetcher({ maxBytes: 1024 }).fetch(URL_, ALLOWED, NONE))).toBe("TOO_LARGE");
    handler = (_req, res) => {
      res.writeHead(200); // chunked: no declared length
      res.write("a".repeat(800));
      res.end("b".repeat(800));
    };
    expect(await reason(fetcher({ maxBytes: 1024 }).fetch(URL_, ALLOWED, NONE))).toBe("TOO_LARGE");
    handler = (_req, res) => res.writeHead(200).end("c".repeat(1024));
    expect(await fetcher({ maxBytes: 1024 }).fetch(URL_, ALLOWED, NONE)).toMatchObject({ kind: "fetched" });
  });

  it("FR-CON-02 one deadline covers the whole exchange", async () => {
    handler = (_req, res) => {
      res.writeHead(200);
      res.write("<rss>"); // then nothing
    };
    expect(await reason(fetcher({ timeoutMs: 150 }).fetch(URL_, ALLOWED, NONE))).toBe("TIMEOUT");
    handler = () => undefined; // never answers
    expect(await reason(fetcher({ timeoutMs: 150 }).fetch(URL_, ALLOWED, NONE))).toBe("TIMEOUT");
  });

  it("FR-CON-02 follows at most three redirects, and only inside the allowlist", async () => {
    handler = (req, res) => {
      if (req.url === "/press.xml?x=1") res.writeHead(302, { location: "/moved/feed.xml" }).end();
      else res.writeHead(200).end(RSS);
    };
    expect(await fetcher().fetch(URL_, ALLOWED, NONE)).toMatchObject({ kind: "fetched", body: RSS });
    expect(seen.map((r) => r.url)).toEqual(["/press.xml?x=1", "/moved/feed.xml"]);

    handler = (_req, res) => res.writeHead(301, { location: "https://elsewhere.example.net/feed.xml" }).end();
    expect(await reason(fetcher().fetch(URL_, ALLOWED, NONE))).toBe("BLOCKED_HOST_NOT_ALLOWED");
    handler = (_req, res) => res.writeHead(301, { location: "https://169.254.169.254/latest/meta-data/" }).end();
    expect(await reason(fetcher().fetch(URL_, ALLOWED, NONE))).toBe("BLOCKED_HOST_IS_AN_ADDRESS");
    handler = (_req, res) => res.writeHead(307, { location: "http://feeds.example.org/press.xml" }).end();
    expect(await reason(fetcher().fetch(URL_, ALLOWED, NONE))).toBe("BLOCKED_SCHEME_NOT_HTTPS");
    let hops = 0;
    handler = (_req, res) => res.writeHead(302, { location: `/hop/${String(++hops)}` }).end();
    expect(await reason(fetcher().fetch(URL_, ALLOWED, NONE))).toBe("BLOCKED_TOO_MANY_REDIRECTS");
    expect(hops).toBe(4); // the first answer and three followed redirects
  });

  it("FR-CON-02 a host that resolves to a private address is never contacted (DNS rebinding)", async () => {
    const privately = fetcher({
      resolve: () => Promise.resolve(["93.184.216.34", "10.0.0.7"]),
      isAllowedAddress: undefined,
    });
    expect(await reason(privately.fetch(URL_, ALLOWED, NONE))).toBe("BLOCKED_ADDRESS_NOT_PUBLIC");
    const metadata = fetcher({ resolve: () => Promise.resolve(["169.254.169.254"]), isAllowedAddress: undefined });
    expect(await reason(metadata.fetch(URL_, ALLOWED, NONE))).toBe("BLOCKED_ADDRESS_NOT_PUBLIC");
    expect(await reason(fetcher().fetch("https://other.example.org/feed", ALLOWED, NONE))).toBe(
      "BLOCKED_HOST_NOT_ALLOWED",
    );
    expect(seen).toEqual([]);
  });

  it("FR-CON-04 a failure carries a fixed code and nothing of the URL, the response or the error", async () => {
    const failing = fetcher({ resolve: () => Promise.reject(new Error("getaddrinfo ENOTFOUND feeds.example.org")) });
    const error = await failing.fetch(URL_, ALLOWED, NONE).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FeedFetchError);
    expect((error as FeedFetchError).reason).toBe("FETCH_FAILED");
    expect(JSON.stringify(error) + String((error as Error).message)).not.toContain("feeds.example.org");
  });
});
