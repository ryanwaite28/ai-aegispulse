// Connector model (§7.2, FR-CON-01). Pure types and rules; no I/O.
import { DomainError } from "@aegispulse/ts-platform/errors";
import type { Category } from "./market-event.js";
import type { TrustLevel } from "./webhook-source.js";

export const CONNECTOR_KINDS = ["RSS", "ATOM", "SEC_EDGAR_ATOM", "JSON_FEED"] as const;
export type ConnectorKind = (typeof CONNECTOR_KINDS)[number];
export type ConnectorStatus = "ACTIVE" | "DISABLED" | "PAUSED_ERROR";
export type ConnectorMapping = Readonly<Record<string, string>>;

export const MIN_INTERVAL_MINUTES = 15;
export const MAX_INTERVAL_MINUTES = 1440;

export interface Connector {
  readonly id: string;
  readonly tenantId: string;
  readonly connectorKey: string;
  readonly kind: ConnectorKind;
  readonly url: string;
  readonly allowedHosts: readonly string[];
  readonly schedule: { readonly intervalMinutes: number };
  readonly category: Category;
  readonly trustLevel: TrustLevel;
  readonly mapping: ConnectorMapping | null;
  readonly status: ConnectorStatus;
  readonly lastRunAt: string | null;
  readonly nextRunAt: string;
  readonly consecutiveFailures: number;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

function invalid(field: string, message: string): DomainError {
  return new DomainError("VALIDATION_ERROR", "request failed validation", { details: [{ field, message }] });
}

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * FR-CON-01: https only. The feed's host becomes the connector's allowlist: a fetch, and every redirect of it, stays
 * on that host (FR-CON-02). Credentials in the URL, a port other than 443 and a host that is not a DNS name with a
 * dot (an IP literal, `localhost`) are refused here; the fetch-time guard still resolves and checks the address.
 */
export function feedTarget(raw: string): { url: string; allowedHosts: string[] } {
  if (!URL.canParse(raw)) throw invalid("url", "must be a URL");
  const url = new URL(raw);
  if (url.protocol !== "https:") throw invalid("url", "must be an https URL");
  if (url.username !== "" || url.password !== "") throw invalid("url", "must not carry credentials");
  if (url.port !== "") throw invalid("url", "must use the default https port");
  const host = url.hostname.toLowerCase();
  if (!HOSTNAME.test(host) || /^[0-9.]+$/.test(host)) throw invalid("url", "the host must be a DNS name");
  url.hash = "";
  return { url: url.toString(), allowedHosts: [host] };
}

/** Canonical fields a JSON_FEED mapping may name. `items` locates the array of items; the others are read per item. */
export const MAPPING_REQUIRED = ["items", "title", "publishedAt"] as const;
export const MAPPING_OPTIONAL = ["externalId", "summary", "body", "url"] as const;
const MAPPING_FIELDS: readonly string[] = [...MAPPING_REQUIRED, ...MAPPING_OPTIONAL];

/**
 * The JSONPath subset a mapping may use: `$`, then member names (`.name`, `['name']`) and array indexes (`[0]`).
 * No wildcards, filters, slices or recursive descent: a mapping names one place, and evaluating it cannot be made
 * expensive by the feed.
 */
export const JSON_PATH = /^\$(\.[A-Za-z_][A-Za-z0-9_-]*|\[(0|[1-9][0-9]{0,3})\]|\['[^'\\\]]{1,64}'\])*$/;
const MAX_PATH_LENGTH = 200;

/** FR-CON-01: `mapping` is required for JSON_FEED and has no meaning for the XML kinds. */
export function checkMapping(
  kind: ConnectorKind,
  mapping: ConnectorMapping | undefined | null,
): ConnectorMapping | null {
  if (kind !== "JSON_FEED") {
    if (mapping !== undefined && mapping !== null && Object.keys(mapping).length > 0) {
      throw invalid("mapping", "only a JSON_FEED connector has a mapping");
    }
    return null;
  }
  if (mapping === undefined || mapping === null) throw invalid("mapping", "required for JSON_FEED");
  for (const field of MAPPING_REQUIRED) {
    if (mapping[field] === undefined) throw invalid(`mapping.${field}`, "required for JSON_FEED");
  }
  const out: Record<string, string> = {};
  for (const [field, path] of Object.entries(mapping)) {
    if (!MAPPING_FIELDS.includes(field)) throw invalid(`mapping.${field}`, "not a canonical field");
    if (path.length > MAX_PATH_LENGTH || !JSON_PATH.test(path)) {
      throw invalid(`mapping.${field}`, "must be a JSONPath of member names and indexes, such as $.data.items");
    }
    out[field] = path;
  }
  return out;
}

export function checkInterval(minutes: number): number {
  if (!Number.isInteger(minutes) || minutes < MIN_INTERVAL_MINUTES || minutes > MAX_INTERVAL_MINUTES) {
    throw invalid("schedule.intervalMinutes", `must be ${MIN_INTERVAL_MINUTES} to ${MAX_INTERVAL_MINUTES}`);
  }
  return minutes;
}

/**
 * When a changed connector runs next. Becoming ACTIVE (enabled, or resumed after PAUSED_ERROR) and a new URL run at
 * once; a new interval counts from the last run; anything else leaves the schedule alone.
 */
export function nextRunAfterUpdate(
  current: Connector,
  next: { status: ConnectorStatus; url: string; intervalMinutes: number },
  now: Date,
): Date {
  if ((next.status === "ACTIVE" && current.status !== "ACTIVE") || next.url !== current.url) return now;
  if (next.intervalMinutes !== current.schedule.intervalMinutes && current.lastRunAt !== null) {
    return new Date(Date.parse(current.lastRunAt) + next.intervalMinutes * 60_000);
  }
  return new Date(current.nextRunAt);
}
