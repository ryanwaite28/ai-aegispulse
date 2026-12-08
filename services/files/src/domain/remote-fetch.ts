// Remote fetch rules (FR-FILE-11). Pure: which URL may be fetched and which address may be connected to.
// - https only, port 443 only, no credentials in the URL, the host by name (never an IP literal) and on the caller's
//   allowlist;
// - an address is acceptable only when it is public unicast: loopback, private, link-local (the cloud metadata
//   address 169.254.169.254 among them), carrier-grade NAT, unique-local, multicast, reserved and documentation
//   ranges are refused, and so is every IPv6 form that carries an IPv4 address inside (mapped, NAT64, 6to4, Teredo);
// - a redirect is a new URL and passes the same rules; at most three are followed.
import { BlockList, isIP } from "node:net";
import { DomainError } from "@aegispulse/ts-platform/errors";

export const MAX_REMOTE_BYTES = 64 * 1024 * 1024;
export const REMOTE_TIMEOUT_MS = 30_000;
export const MAX_REDIRECTS = 3;
export const MAX_URL_LENGTH = 2048;

export type BlockReason =
  | "URL_INVALID"
  | "SCHEME_NOT_HTTPS"
  | "CREDENTIALS_IN_URL"
  | "PORT_NOT_ALLOWED"
  | "HOST_IS_AN_ADDRESS"
  | "HOST_NOT_ALLOWED"
  | "ADDRESS_NOT_PUBLIC"
  | "TOO_MANY_REDIRECTS";

/** A fetch the guard refused. The reason is a fixed code; the URL is never part of the message. */
export class RemoteFetchBlockedError extends DomainError {
  constructor(readonly reason: BlockReason) {
    super("VALIDATION_ERROR", "the remote file may not be fetched", {
      details: [{ field: "url", message: reason }],
    });
  }
}

const NOT_PUBLIC = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
] as const) {
  NOT_PUBLIC.addSubnet(network, prefix, "ipv4");
}
/** IPv6 is acceptable only inside global unicast 2000::/3, minus the ranges below. */
const GLOBAL_UNICAST = new BlockList();
GLOBAL_UNICAST.addSubnet("2000::", 3, "ipv6");
for (const [network, prefix] of [
  ["2001::", 23], // IETF protocol assignments: Teredo (2001::/32), ORCHID, benchmarking
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4: carries an IPv4 address
  ["3fff::", 20], // documentation
] as const) {
  NOT_PUBLIC.addSubnet(network, prefix, "ipv6");
}

/** Whether a resolved address is public unicast. Anything that is not a plain IPv4 or IPv6 address is refused. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !NOT_PUBLIC.check(address, "ipv4");
  if (family === 6) {
    // Outside 2000::/3 lie loopback, unspecified, IPv4-mapped (::ffff:0:0/96), NAT64 (64:ff9b::/96), unique-local
    // (fc00::/7, fd00::/8 among them), link-local (fe80::/10) and multicast (ff00::/8).
    return GLOBAL_UNICAST.check(address, "ipv6") && !NOT_PUBLIC.check(address, "ipv6");
  }
  return false;
}

/** Lower case, without a trailing dot. */
export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "");
}

export interface RemoteTarget {
  /** The validated URL (https, port 443, no credentials, no fragment). */
  readonly url: URL;
  readonly host: string;
}

/**
 * The URL as a fetch target, or RemoteFetchBlockedError. The WHATWG parser has already turned every numeric spelling
 * of an IPv4 host (decimal `2130706433`, hex `0x7f.1`, octal `0177.0.0.1`) into dotted form, so one check covers them.
 */
export function remoteTarget(raw: string, allowedHosts: readonly string[]): RemoteTarget {
  if (raw.length > MAX_URL_LENGTH) throw new RemoteFetchBlockedError("URL_INVALID");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RemoteFetchBlockedError("URL_INVALID");
  }
  if (url.protocol !== "https:") throw new RemoteFetchBlockedError("SCHEME_NOT_HTTPS");
  if (url.username !== "" || url.password !== "") throw new RemoteFetchBlockedError("CREDENTIALS_IN_URL");
  if (url.port !== "" && url.port !== "443") throw new RemoteFetchBlockedError("PORT_NOT_ALLOWED");
  const host = normalizeHost(url.hostname);
  if (host === "" || host.startsWith("[") || isIP(host) !== 0) throw new RemoteFetchBlockedError("HOST_IS_AN_ADDRESS");
  if (!allowedHosts.map(normalizeHost).includes(host)) throw new RemoteFetchBlockedError("HOST_NOT_ALLOWED");
  url.hash = "";
  return { url, host };
}

/** The target a redirect leads to: resolved against the current URL and held to the same rules. */
export function redirectTarget(
  current: RemoteTarget,
  location: string | undefined,
  hop: number,
  allowedHosts: readonly string[],
): RemoteTarget {
  if (hop > MAX_REDIRECTS) throw new RemoteFetchBlockedError("TOO_MANY_REDIRECTS");
  if (location === undefined || location === "") throw new RemoteFetchBlockedError("URL_INVALID");
  let next: URL;
  try {
    next = new URL(location, current.url);
  } catch {
    throw new RemoteFetchBlockedError("URL_INVALID");
  }
  return remoteTarget(next.toString(), allowedHosts);
}

/** Every resolved address must be public: one private answer among public ones is how DNS rebinding starts. */
export function requirePublicAddresses(addresses: readonly string[]): void {
  if (addresses.length === 0 || !addresses.every(isPublicAddress)) {
    throw new RemoteFetchBlockedError("ADDRESS_NOT_PUBLIC");
  }
}

/** What is stored as the file's source: scheme, host and path. The query can carry a token and is dropped. */
export function storedSourceUrl(url: URL): string {
  return `${url.origin}${url.pathname}`.slice(0, MAX_URL_LENGTH);
}

/** A display name from the URL's last path segment, when the caller gave none. */
export function filenameFromUrl(url: URL): string {
  const last =
    url.pathname
      .split("/")
      .filter((s) => s !== "")
      .pop() ?? "";
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/** The media type of a Content-Type header value (`text/html; charset=utf-8` → `text/html`). */
export function mediaType(header: string | undefined): string {
  return (header ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}
