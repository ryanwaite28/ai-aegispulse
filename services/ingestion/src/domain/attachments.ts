// Webhook attachments (FR-WHK-06). Pure: which attachments of a delivery may be fetched, and what is noted on the
// delivery for each. An attachment is fetched only when its host is on the source's allowedAttachmentHosts; any other
// is noted as attachment_rejected and never fetched. The fetch itself, with the SSRF guard, is the Files service's
// (FR-FILE-11): this rule decides who is asked at all.
export interface AttachmentDescriptor {
  readonly url: string;
  readonly filename: string;
  readonly contentType: string;
}

/** The content types a file may have (FR-FILE-01). */
export const ATTACHMENT_CONTENT_TYPES = [
  "application/pdf",
  "text/html",
  "text/csv",
  "application/json",
  "text/plain",
] as const;
export type AttachmentContentType = (typeof ATTACHMENT_CONTENT_TYPES)[number];

/** The declared media type without parameters, when it is one a file may have. */
export function declaredContentType(contentType: string): AttachmentContentType | undefined {
  const media = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  return ATTACHMENT_CONTENT_TYPES.find((t) => t === media);
}

export type AttachmentRejection = "HOST_NOT_ALLOWED" | "URL_INVALID";

export type AttachmentPlan =
  | { readonly index: number; readonly fetch: true; readonly host: string; readonly descriptor: AttachmentDescriptor }
  | { readonly index: number; readonly fetch: false; readonly host: string; readonly reason: AttachmentRejection };

/** What a delivery's `attachment_notes` holds per attachment. The host and the file name, never the URL. */
export type AttachmentNote =
  | { index: number; host: string; filename: string; status: "registered"; fileId: string }
  | { index: number; host: string; filename: string; status: "attachment_rejected"; reason: AttachmentRejection }
  | { index: number; host: string; filename: string; status: "failed"; reason: string };

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "");
}

/** The host of an https URL, lower case; undefined for anything else. */
export function attachmentHost(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname !== "" ? normalizeHost(parsed.hostname) : undefined;
  } catch {
    return undefined;
  }
}

/** One plan per attachment, in the delivery's order: fetch (allowlisted host) or reject. Exact host match only. */
export function planAttachments(
  attachments: readonly AttachmentDescriptor[],
  allowedHosts: readonly string[],
): AttachmentPlan[] {
  const allowed = new Set(allowedHosts.map(normalizeHost));
  return attachments.map((descriptor, index) => {
    const host = attachmentHost(descriptor.url);
    if (host === undefined) return { index, fetch: false, host: "", reason: "URL_INVALID" };
    if (!allowed.has(host)) return { index, fetch: false, host, reason: "HOST_NOT_ALLOWED" };
    return { index, fetch: true, host, descriptor };
  });
}

/** The key that makes a repeated request for the same attachment register one file (FR-FILE-11). */
export function attachmentIdempotencyKey(deliveryUuid: string, index: number): string {
  return `attachment:${deliveryUuid}:${String(index)}`;
}
