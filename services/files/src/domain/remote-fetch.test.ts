// FR-FILE-11: the SSRF rules, as pure functions. The fetcher's tests cover the connection itself.
import { describe, expect, it } from "vitest";
import {
  filenameFromUrl,
  isPublicAddress,
  mediaType,
  redirectTarget,
  remoteTarget,
  RemoteFetchBlockedError,
  requirePublicAddresses,
  storedSourceUrl,
  type BlockReason,
} from "./remote-fetch.js";

const ALLOWED = ["files.example.org", "CDN.Example.org."];
const reason = (fn: () => unknown): BlockReason | "allowed" => {
  try {
    fn();
    return "allowed";
  } catch (e) {
    if (e instanceof RemoteFetchBlockedError) return e.reason;
    throw e;
  }
};

describe("remote fetch rules (FR-FILE-11)", () => {
  it("FR-FILE-11 only an https URL on port 443 to an allowlisted host name is a target", () => {
    const t = remoteTarget("https://Files.Example.org/reports/q3.pdf?token=abc#page=2", ALLOWED);
    expect([t.host, t.url.toString()]).toEqual([
      "files.example.org",
      "https://files.example.org/reports/q3.pdf?token=abc",
    ]);
    expect(remoteTarget("https://cdn.example.org:443/a", ALLOWED).host).toBe("cdn.example.org");
    expect(remoteTarget("https://files.example.org./a", ALLOWED).host).toBe("files.example.org");

    const blocked: [string, BlockReason][] = [
      ["http://files.example.org/a", "SCHEME_NOT_HTTPS"],
      ["ftp://files.example.org/a", "SCHEME_NOT_HTTPS"],
      ["file:///etc/passwd", "SCHEME_NOT_HTTPS"],
      ["gopher://files.example.org/", "SCHEME_NOT_HTTPS"],
      ["https://user:pass@files.example.org/a", "CREDENTIALS_IN_URL"],
      ["https://files.example.org@evil.example.net/a", "CREDENTIALS_IN_URL"],
      ["https://files.example.org:8443/a", "PORT_NOT_ALLOWED"],
      ["https://evil.example.net/a", "HOST_NOT_ALLOWED"],
      ["https://files.example.org.evil.example.net/a", "HOST_NOT_ALLOWED"],
      ["https://sub.files.example.org/a", "HOST_NOT_ALLOWED"], // no wildcard
      ["https://localhost/a", "HOST_NOT_ALLOWED"],
      ["not a url", "URL_INVALID"],
      ["https://", "URL_INVALID"],
      [`https://files.example.org/${"a".repeat(2048)}`, "URL_INVALID"],
    ];
    for (const [url, why] of blocked) expect([url, reason(() => remoteTarget(url, ALLOWED))]).toEqual([url, why]);
    expect(reason(() => remoteTarget("https://files.example.org/a", []))).toBe("HOST_NOT_ALLOWED");
  });

  it("FR-FILE-11 a host given as an address is refused in every spelling, even when it is on the allowlist", () => {
    const spellings = [
      "https://127.0.0.1/a",
      "https://2130706433/a", // decimal 127.0.0.1
      "https://0x7f000001/a", // hex
      "https://0177.0.0.1/a", // octal
      "https://127.1/a", // short form
      "https://169.254.169.254/latest/meta-data/",
      "https://[::1]/a",
      "https://[::ffff:127.0.0.1]/a",
      "https://[fd00::1]/a",
      "https://8.8.8.8/a", // a public address is still not a name
    ];
    const everything = [...ALLOWED, "127.0.0.1", "2130706433", "[::1]", "::1", "169.254.169.254", "8.8.8.8"];
    for (const url of spellings) {
      expect([url, reason(() => remoteTarget(url, everything))]).toEqual([url, "HOST_IS_AN_ADDRESS"]);
    }
  });

  it("FR-FILE-11 private, loopback, link-local, metadata and reserved addresses are not public (IPv4 and IPv6)", () => {
    const refused = [
      "0.0.0.0",
      "10.0.0.1",
      "10.255.255.255",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "169.254.0.1",
      "172.16.0.1",
      "172.31.255.255",
      "192.0.0.1",
      "192.0.2.1",
      "192.88.99.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.19.255.255",
      "198.51.100.7",
      "203.0.113.7",
      "224.0.0.1",
      "239.255.255.255",
      "240.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "::ffff:8.8.8.8", // mapped addresses are refused whatever they carry
      "::ffff:7f00:1",
      "64:ff9b::7f00:1", // NAT64
      "100::1", // discard
      "2001::1", // Teredo
      "2001:db8::1", // documentation
      "2002:7f00:1::1", // 6to4 of 127.0.0.1
      "3fff::1",
      "fc00::1",
      "fd00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "fec0::1",
      "ff02::1",
      "not-an-address",
      "",
      "1.2.3",
      "8.8.8.8/32",
    ];
    for (const address of refused) expect([address, isPublicAddress(address)]).toEqual([address, false]);
    const accepted = ["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.15.255.255", "172.32.0.1", "100.63.255.255"];
    for (const address of [...accepted, "2606:4700:4700::1111", "2a00:1450:4001:81b::200e", "2001:4860:4860::8888"]) {
      expect([address, isPublicAddress(address)]).toEqual([address, true]);
    }
  });

  it("FR-FILE-11 one private answer among public ones refuses the name (DNS rebinding)", () => {
    expect(reason(() => requirePublicAddresses(["93.184.216.34", "2606:4700:4700::1111"]))).toBe("allowed");
    expect(reason(() => requirePublicAddresses(["93.184.216.34", "10.0.0.5"]))).toBe("ADDRESS_NOT_PUBLIC");
    expect(reason(() => requirePublicAddresses(["2606:4700:4700::1111", "fd00::5"]))).toBe("ADDRESS_NOT_PUBLIC");
    expect(reason(() => requirePublicAddresses([]))).toBe("ADDRESS_NOT_PUBLIC");
  });

  it("FR-FILE-11 a redirect is held to the same rules and at most three are followed", () => {
    const start = remoteTarget("https://files.example.org/a/b.pdf", ALLOWED);
    expect(redirectTarget(start, "/c/d.pdf", 1, ALLOWED).url.toString()).toBe("https://files.example.org/c/d.pdf");
    expect(redirectTarget(start, "https://cdn.example.org/x", 3, ALLOWED).host).toBe("cdn.example.org");
    const hop = (location: string | undefined, n = 1): BlockReason | "allowed" =>
      reason(() => redirectTarget(start, location, n, ALLOWED));
    expect(hop("https://169.254.169.254/latest/meta-data/")).toBe("HOST_IS_AN_ADDRESS");
    expect(hop("http://files.example.org/a")).toBe("SCHEME_NOT_HTTPS");
    expect(hop("//evil.example.net/a")).toBe("HOST_NOT_ALLOWED");
    expect(hop("https://files.example.org:22/")).toBe("PORT_NOT_ALLOWED");
    expect(hop(undefined)).toBe("URL_INVALID");
    expect(hop("")).toBe("URL_INVALID");
    expect(hop("/again", 4)).toBe("TOO_MANY_REDIRECTS");
  });

  it("FR-FILE-11 the refusal names a fixed reason and never the URL", () => {
    const e = new RemoteFetchBlockedError("HOST_NOT_ALLOWED");
    expect([e.code, e.message]).toEqual(["VALIDATION_ERROR", "the remote file may not be fetched"]);
    expect(JSON.stringify(e.details)).toBe('[{"field":"url","message":"HOST_NOT_ALLOWED"}]');
  });

  it("FR-FILE-11 the stored source drops the query, and the file name and media type come from fixed places", () => {
    const u = new URL("https://files.example.org/reports/Q3%20report.pdf?token=secret&sig=abc");
    expect(storedSourceUrl(u)).toBe("https://files.example.org/reports/Q3%20report.pdf");
    expect(filenameFromUrl(u)).toBe("Q3 report.pdf");
    expect(filenameFromUrl(new URL("https://files.example.org/"))).toBe("");
    expect(filenameFromUrl(new URL("https://files.example.org/a/%E0%A4%A"))).toBe("%E0%A4%A");
    expect(mediaType("Text/HTML; charset=utf-8")).toBe("text/html");
    expect(mediaType(undefined)).toBe("");
  });
});
