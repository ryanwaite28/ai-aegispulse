// Remote fetch rules of the files service (FR-FILE-11). The guard itself (which URL may be fetched, which address
// may be connected to) lives in the kit, `@aegispulse/ts-platform/remote-fetch`, because ingestion's connectors use
// the same one (FR-CON-02). This module adds what is specific to fetching a file.
export {
  isPublicAddress,
  MAX_REDIRECTS,
  MAX_URL_LENGTH,
  normalizeHost,
  redirectTarget,
  RemoteFetchBlockedError,
  remoteTarget,
  requirePublicAddresses,
  type BlockReason,
  type RemoteTarget,
} from "@aegispulse/ts-platform/remote-fetch";
import { MAX_URL_LENGTH } from "@aegispulse/ts-platform/remote-fetch";

export const MAX_REMOTE_BYTES = 64 * 1024 * 1024;
export const REMOTE_TIMEOUT_MS = 30_000;

/** What is stored as the file's source: scheme, host and path. The query can carry a token and is dropped. */
export function storedSourceUrl(url: URL): string {
  return `${url.origin}${url.pathname}`.slice(0, MAX_URL_LENGTH);
}

/** A display name from the URL's last path segment, when the caller gave none. */
export function filenameFromUrl(url: URL): string {
  const last = url.pathname.split("/").findLast((s) => s !== "") ?? "";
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
