// Notification rendering (FR-NOTIF-01, FR-NOTIF-02). Pure: a `notification.requested` payload in, a push out.
import { createHash } from "node:crypto";
import { TEMPLATE_IDS, TEMPLATES, type TemplateId } from "../templates/index.js";

export const SEVERITIES = ["INFO", "LOW", "MEDIUM", "HIGH", "CRITICAL"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** FR-NOTIF-01: a request with the same key inside this window is the same notification. */
export const DEDUP_WINDOW_MS = 10 * 60_000;
/** A variable's value in a message: enough for an id, a label or a name, never for a document. */
const MAX_VALUE_LENGTH = 200;
const MAX_KEY_LENGTH = 256;

export interface NotificationRequest {
  readonly templateId: TemplateId;
  readonly severity: Severity;
  readonly notificationKey: string;
  readonly vars: Readonly<Record<string, string | number>>;
}

export interface Push {
  /** UUIDv5 of the notification key: the same request is the same message on every replica and after a restart. */
  readonly id: string;
  readonly title: string;
  readonly message: string;
  readonly priority: 3 | 4 | 5;
  readonly tags: readonly string[];
}

export class InvalidNotificationError extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const isScalar = (v: unknown): v is string | number =>
  typeof v === "string" || (typeof v === "number" && Number.isFinite(v));

function checkHeader(payload: Record<string, unknown>): { templateId: TemplateId; severity: Severity; key: string } {
  const { templateId, severity, notificationKey } = payload;
  if (typeof templateId !== "string" || !(TEMPLATE_IDS as readonly string[]).includes(templateId)) {
    throw new InvalidNotificationError("unknown templateId");
  }
  if (typeof severity !== "string" || !(SEVERITIES as readonly string[]).includes(severity)) {
    throw new InvalidNotificationError("unknown severity");
  }
  if (typeof notificationKey !== "string" || notificationKey === "" || notificationKey.length > MAX_KEY_LENGTH) {
    throw new InvalidNotificationError("notificationKey is missing or too long");
  }
  return { templateId: templateId as TemplateId, severity: severity as Severity, key: notificationKey };
}

/** The template's lookup pair: an id to look up (a UUID), a name sent instead (a string), or both; never neither. */
function lookupVars(
  lookup: { readonly name: string; readonly from: string },
  vars: Record<string, unknown>,
): Record<string, string> {
  const id = vars[lookup.from];
  const name = vars[lookup.name];
  if (id !== undefined && !(typeof id === "string" && UUID.test(id))) {
    throw new InvalidNotificationError(`vars.${lookup.from} is not a uuid`);
  }
  if (name !== undefined && typeof name !== "string") {
    throw new InvalidNotificationError(`vars.${lookup.name} is not a string`);
  }
  if (id === undefined && name === undefined) throw new InvalidNotificationError(`vars.${lookup.from} is missing`);
  const out: Record<string, string> = {};
  if (typeof id === "string") out[lookup.from] = id;
  if (typeof name === "string") out[lookup.name] = name;
  return out;
}

/** The payload as a request, or InvalidNotificationError naming what is wrong (never the values). */
export function requestOf(payload: unknown): NotificationRequest {
  if (!isRecord(payload)) throw new InvalidNotificationError("payload is not an object");
  const { templateId, severity, key } = checkHeader(payload);
  const { vars } = payload;
  if (!isRecord(vars)) throw new InvalidNotificationError("vars is not an object");
  const template = TEMPLATES[templateId];
  const flat: Record<string, string | number> = {};
  for (const name of template.vars) {
    const value = vars[name];
    if (!isScalar(value)) throw new InvalidNotificationError(`vars.${name} is missing or not a scalar`);
    flat[name] = value;
  }
  if (template.lookup !== undefined) Object.assign(flat, lookupVars(template.lookup, vars));
  return { templateId, severity, notificationKey: key, vars: flat };
}

/** FR-NOTIF-01: CRITICAL → 5, HIGH → 4, anything else → 3 (ntfy's default). */
export function priority(severity: Severity): 3 | 4 | 5 {
  if (severity === "CRITICAL") return 5;
  return severity === "HIGH" ? 4 : 3;
}

/** C0 and C1 control characters and the two Unicode line separators. */
function isControl(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
}

/** One line, printable: a value cannot add lines or control characters to a message, and long values are cut. */
function clean(value: string | number): string {
  const printable = Array.from(String(value), (ch) => (isControl(ch.codePointAt(0) ?? 0) ? " " : ch)).join("");
  return printable.replace(/ {2,}/g, " ").trim().slice(0, MAX_VALUE_LENGTH);
}

/**
 * `consoleUrl` comes from configuration, never from the request: a link in a push always leads to the console.
 * `lookedUp` is the display name the dispatcher found for the template's lookup, if any.
 */
export function render(request: NotificationRequest, consoleUrl: string, lookedUp?: string): Push {
  const template = TEMPLATES[request.templateId];
  const values: Record<string, string> = { consoleUrl: consoleUrl.replace(/\/+$/, "") };
  for (const name of template.vars) values[name] = clean(request.vars[name] ?? "");
  if (template.lookup !== undefined) {
    const { name, from } = template.lookup;
    values[name] = clean(lookedUp ?? request.vars[name] ?? request.vars[from] ?? "");
  }
  // A single pass over the template: a value that itself looks like "{caseId}" is not expanded.
  const message = template.body.replace(/\{([A-Za-z]+)\}/g, (whole, name: string) => values[name] ?? whole);
  return {
    id: messageId(request.notificationKey),
    title: template.title,
    message,
    priority: priority(request.severity),
    tags: [request.templateId, request.severity.toLowerCase()],
  };
}

/** RFC 4122 namespace for AegisPulse notification keys (a fixed random UUID). */
const NAMESPACE = "6f0d1c2e-7a43-4b0c-9d55-3c8f2a61b7e4";

/** UUIDv5 (SHA-1, RFC 4122 §4.3) of the notification key. */
export function messageId(notificationKey: string): string {
  const namespace = Buffer.from(NAMESPACE.replaceAll("-", ""), "hex");
  const hash = createHash("sha1").update(namespace).update(notificationKey, "utf8").digest();
  const bytes = hash.subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
