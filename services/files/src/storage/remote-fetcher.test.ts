// FR-FILE-11: the guarded fetcher against a local server. The transport seam swaps TLS for plain HTTP on a local port
// (the options the fetcher asks for are asserted separately); the address policy is the real one unless a test says so.
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { RequestOptions } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GuardedRemoteFetcher, type RemoteFetcherOptions, type Transport } from "./remote-fetcher.js";

const ALLOWED = ["files.example.org", "cdn.example.org"];
const PDF = Buffer.from("%PDF-1.7 remote attachment\n");
let server: Server;
let port: number;
let directory: string;
let seen: { url: string; headers: IncomingMessage["headers"] }[];
let handler: (req: IncomingMessage, res: ServerResponse) => void;
let asked: RequestOptions[];

/** The fetcher's request without its TLS parts, aimed at a local port. */
function plain(options: RequestOptions, to: number): RequestOptions {
  const rest: RequestOptions = { ...options, port: to };
  delete rest.protocol;
  delete rest.servername;
  return rest;
}

/** Plain HTTP to the local server instead of TLS to port 443; everything else is the fetcher's own request. */
const local: Transport = (options, onResponse) => {
  asked.push(options);
  return httpRequest(plain(options, port), onResponse);
};
const loopbackOk = (address: string): boolean => address === "127.0.0.1";
const fetcher = (options: RemoteFetcherOptions = {}): GuardedRemoteFetcher =>
  new GuardedRemoteFetcher({
    resolve: () => Promise.resolve(["127.0.0.1"]),
    isAllowedAddress: loopbackOk,
    transport: local,
    directory,
    ...options,
  });
interface Failure {
  code: string | undefined;
  reason: string | undefined;
  message: string | undefined;
}
const failure = async (p: Promise<unknown>): Promise<Failure> => {
  const e = (await p.then(
    () => ({ code: "ok" }),
    (x: unknown) => x,
  )) as Partial<Failure>;
  return { code: e.code, reason: e.reason, message: e.message };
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
beforeEach(async () => {
  seen = [];
  asked = [];
  directory = await mkdtemp(join(tmpdir(), "remote-fetch-test-"));
  handler = (_req, res) => res.writeHead(200, { "content-type": "Application/PDF; q=1" }).end(PDF);
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("guarded remote fetch (FR-FILE-11)", () => {
  it("FR-FILE-11 fetches an allowlisted file to a private spool file with its size, hash and media type", async () => {
    const file = await fetcher().fetch("https://files.example.org/reports/q3.pdf?sig=abc#frag", ALLOWED);
    expect(file).toMatchObject({
      sizeBytes: PDF.length,
      sha256: createHash("sha256").update(PDF).digest("hex"),
      contentType: "application/pdf",
    });
    expect(file.url.toString()).toBe("https://files.example.org/reports/q3.pdf?sig=abc");
    expect(await readFile(file.path)).toEqual(PDF);
    expect(seen.map((r) => r.url)).toEqual(["/reports/q3.pdf?sig=abc"]);
    await file.discard();
    expect(await readdir(directory)).toEqual([]);
  });

  it("FR-FILE-11 asks for TLS to port 443 with the host as server name and forwards no credentials or cookies", async () => {
    await fetcher().fetch("https://files.example.org/a.pdf", ALLOWED);
    expect(asked[0]).toMatchObject({
      protocol: "https:",
      host: "files.example.org",
      servername: "files.example.org",
      port: 443,
      method: "GET",
      agent: false,
    });
    // Certificate verification is Node's default: the fetcher sets nothing that could relax it.
    expect(Object.keys(asked[0] ?? {})).not.toEqual(
      expect.arrayContaining(["rejectUnauthorized", "ca", "checkServerIdentity"]),
    );
    expect(Object.keys(seen[0]?.headers ?? {}).sort()).toEqual([
      "accept",
      "accept-encoding",
      "connection",
      "host",
      "user-agent",
    ]);
    expect(seen[0]?.headers).toMatchObject({ host: "files.example.org", "accept-encoding": "identity" });
  });

  it("FR-FILE-11 the production fetcher has no seams set: real DNS, the real address policy, TLS", () => {
    // The guard is the kit's client since slice 13b; the fetcher holds one and passes it no seams.
    const fetcherWithDefaults = new GuardedRemoteFetcher() as unknown as { client: Record<string, unknown> };
    const plain = fetcherWithDefaults.client;
    expect((plain["transport"] as { name: string }).name).toBe("request");
    expect((plain["isAllowedAddress"] as (a: string) => boolean)("127.0.0.1")).toBe(false);
    expect((plain["isAllowedAddress"] as (a: string) => boolean)("169.254.169.254")).toBe(false);
  });

  it("FR-FILE-11 SSRF suite: numeric addresses, other schemes and non-allowlisted hosts are refused before any lookup; localhost by its address", async () => {
    let lookups = 0;
    const counting = fetcher({
      resolve: () => {
        lookups += 1;
        return Promise.resolve(["127.0.0.1"]);
      },
    });
    // Even an allowlist that names them does not make an address a host.
    const everything = [...ALLOWED, "localhost", "127.0.0.1", "2130706433", "169.254.169.254", "[::1]"];
    for (const [url, reason] of [
      ["https://127.0.0.1/admin", "HOST_IS_AN_ADDRESS"],
      ["https://2130706433/admin", "HOST_IS_AN_ADDRESS"], // decimal 127.0.0.1
      ["https://0x7f.0.0.1/admin", "HOST_IS_AN_ADDRESS"],
      ["https://169.254.169.254/latest/meta-data/", "HOST_IS_AN_ADDRESS"],
      ["https://[::1]/admin", "HOST_IS_AN_ADDRESS"],
      ["https://[fd00::1]/admin", "HOST_IS_AN_ADDRESS"],
      ["http://files.example.org/a", "SCHEME_NOT_HTTPS"],
      ["https://internal.example.org/a", "HOST_NOT_ALLOWED"],
    ] as const) {
      expect([url, await failure(counting.fetch(url, everything))]).toEqual([
        url,
        { code: "VALIDATION_ERROR", reason, message: "the remote file may not be fetched" },
      ]);
    }
    expect(lookups).toBe(0);

    // "localhost" is a name, and a tenant could allowlist it: the real address policy refuses what it resolves to.
    const real = new GuardedRemoteFetcher({
      resolve: () => Promise.resolve(["127.0.0.1"]),
      transport: local,
      directory,
    });
    expect(await failure(real.fetch("https://localhost/admin", everything))).toEqual({
      code: "VALIDATION_ERROR",
      reason: "ADDRESS_NOT_PUBLIC",
      message: "the remote file may not be fetched",
    });
    expect(seen).toEqual([]); // nothing was ever connected to
  });

  it("FR-FILE-11 a name that resolves to a private, loopback, link-local or metadata address is refused without a connection", async () => {
    for (const answers of [
      ["127.0.0.1"],
      ["10.0.0.5"],
      ["169.254.169.254"],
      ["192.168.1.10"],
      ["100.64.0.1"],
      ["::1"],
      ["fd00::5"],
      ["fe80::1"],
      ["::ffff:10.0.0.5"],
      ["93.184.216.34", "10.0.0.5"], // one private answer among public ones (DNS rebinding)
      [],
    ]) {
      const real = new GuardedRemoteFetcher({ resolve: () => Promise.resolve(answers), transport: local, directory });
      expect([answers, await failure(real.fetch("https://files.example.org/a.pdf", ALLOWED))]).toEqual([
        answers,
        { code: "VALIDATION_ERROR", reason: "ADDRESS_NOT_PUBLIC", message: "the remote file may not be fetched" },
      ]);
    }
    expect(seen).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("FR-FILE-11 the connection is pinned to the checked address, and the peer is checked again on connect (DNS rebinding fixture)", async () => {
    // The resolver answers once per hop: the request must dial that answer and never resolve the name again.
    let lookups = 0;
    const pinned = fetcher({
      resolve: () => {
        lookups += 1;
        return Promise.resolve(lookups === 1 ? ["127.0.0.1"] : ["10.0.0.5"]);
      },
    });
    await (await pinned.fetch("https://files.example.org/a.pdf", ALLOWED)).discard();
    expect(lookups).toBe(1);

    // The address passes the check before the connection and fails it once connected: no request is written.
    let checks = 0;
    const rebound = fetcher({
      isAllowedAddress: () => {
        checks += 1;
        return checks === 1;
      },
    });
    seen = [];
    expect(await failure(rebound.fetch("https://files.example.org/a.pdf", ALLOWED))).toMatchObject({
      code: "VALIDATION_ERROR",
      reason: "ADDRESS_NOT_PUBLIC",
    });
    expect(checks).toBe(2);
    expect(seen).toEqual([]);
  });

  it("FR-FILE-11 a redirect is followed only to an allowed target: a private address, another host or a fourth hop is refused", async () => {
    let loopHops = 0; // the endless redirect counts its own hops: nothing of the request goes into a header
    handler = (req, res) => {
      if (req.url === "/start") res.writeHead(302, { location: "/moved.pdf", "set-cookie": "session=abc" }).end();
      else if (req.url === "/moved.pdf") res.writeHead(200, { "content-type": "application/pdf" }).end(PDF);
      else if (req.url === "/to-metadata") res.writeHead(302, { location: "https://169.254.169.254/latest/" }).end();
      else if (req.url === "/to-private-name") res.writeHead(307, { location: "https://cdn.example.org/x" }).end();
      else if (req.url === "/to-other-host") res.writeHead(301, { location: "https://evil.example.net/x" }).end();
      else if (req.url === "/to-http") res.writeHead(308, { location: "http://files.example.org/x" }).end();
      else if (req.url === "/no-location") res.writeHead(302).end();
      else res.writeHead(302, { location: `/loop-${String((loopHops += 1))}` }).end();
    };
    const ok = await fetcher().fetch("https://files.example.org/start", ALLOWED);
    expect(ok.url.pathname).toBe("/moved.pdf");
    expect(seen.map((r) => r.url)).toEqual(["/start", "/moved.pdf"]);
    expect(seen[1]?.headers.cookie).toBeUndefined(); // the redirect's cookie is not sent on

    const blocked = async (path: string, options: RemoteFetcherOptions = {}): Promise<string | undefined> =>
      (await failure(fetcher(options).fetch(`https://files.example.org${path}`, ALLOWED))).reason;
    seen = [];
    expect(await blocked("/to-metadata")).toBe("HOST_IS_AN_ADDRESS");
    expect(await blocked("/to-other-host")).toBe("HOST_NOT_ALLOWED");
    expect(await blocked("/to-http")).toBe("SCHEME_NOT_HTTPS");
    expect(await blocked("/no-location")).toBe("URL_INVALID");
    // An allowlisted name that resolves to a private address after the redirect.
    const byHost = (host: string): Promise<string[]> =>
      Promise.resolve(host === "cdn.example.org" ? ["10.0.0.5"] : ["127.0.0.1"]);
    expect(
      await blocked("/to-private-name", {
        resolve: byHost,
        isAllowedAddress: (a) => a === "127.0.0.1",
      }),
    ).toBe("ADDRESS_NOT_PUBLIC");
    expect(seen.map((r) => r.url)).toEqual([
      "/to-metadata",
      "/to-other-host",
      "/to-http",
      "/no-location",
      "/to-private-name",
    ]);

    seen = [];
    expect(await blocked("/loop-0")).toBe("TOO_MANY_REDIRECTS");
    expect(seen.map((r) => r.url)).toEqual(["/loop-0", "/loop-1", "/loop-2", "/loop-3"]);
    expect(await readdir(directory)).toEqual([ok.path.split("/").pop()]);
  });

  it("FR-FILE-11 the size cap holds for a declared length and for a body that only turns out to be larger", async () => {
    handler = (_req, res) => res.writeHead(200, { "content-length": "4096" }).end(Buffer.alloc(4096));
    expect(await failure(fetcher({ maxBytes: 1024 }).fetch("https://files.example.org/big", ALLOWED))).toMatchObject({
      code: "FILE_TOO_LARGE",
    });
    handler = (_req, res) => {
      res.writeHead(200); // chunked: no length declared
      res.write(Buffer.alloc(800));
      res.end(Buffer.alloc(800));
    };
    expect(await failure(fetcher({ maxBytes: 1024 }).fetch("https://files.example.org/big", ALLOWED))).toMatchObject({
      code: "FILE_TOO_LARGE",
    });
    handler = (_req, res) => res.writeHead(200).end();
    expect(await failure(fetcher().fetch("https://files.example.org/empty", ALLOWED))).toMatchObject({
      code: "VALIDATION_ERROR",
      message: "the remote file is empty",
    });
    expect(await readdir(directory)).toEqual([]); // no partial file is left
  });

  it("FR-FILE-11 one deadline covers the whole exchange, and an error status or a failed connection is not a file", async () => {
    handler = (_req, res) => {
      res.writeHead(200);
      res.write("%PDF-"); // then nothing
    };
    const started = Date.now();
    expect(await failure(fetcher({ timeoutMs: 300 }).fetch("https://files.example.org/slow", ALLOWED))).toEqual({
      code: "DEPENDENCY_UNAVAILABLE",
      reason: undefined,
      message: "the remote file was not received in time",
    });
    expect(Date.now() - started).toBeLessThan(3000);

    handler = (_req, res) => res.writeHead(404).end("not here");
    expect(await failure(fetcher().fetch("https://files.example.org/missing", ALLOWED))).toMatchObject({
      code: "DEPENDENCY_UNAVAILABLE",
      message: "the remote host did not return the file",
    });
    const refused: Transport = (options, onResponse) => {
      return httpRequest(plain(options, 1), onResponse);
    };
    const down = await failure(
      fetcher({ transport: refused }).fetch("https://files.example.org/a?token=s3cr3t", ALLOWED),
    );
    expect(down).toMatchObject({ code: "DEPENDENCY_UNAVAILABLE", message: "the remote file could not be fetched" });
    expect(JSON.stringify(down)).not.toContain("s3cr3t");
    expect(await readdir(directory)).toEqual([]);
  });
});
