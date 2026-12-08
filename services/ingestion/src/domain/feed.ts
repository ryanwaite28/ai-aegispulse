// Feed parsing and normalization (FR-CON-03). Pure: a feed's bytes in, AEGIS_MARKET_EVENT_V1 events out.
// Kinds: RSS 2.0, Atom 1.0, SEC EDGAR Atom (Atom with an accession number in the entry id and the form type as a
// category), and JSON feeds read through the connector's JSONPath mapping.
// An item that cannot become a valid event (no id and no link, no title, no usable date) is skipped and counted; one
// bad item never fails the feed. A document that is not the expected kind fails the run (FeedParseError).
import { createHash } from "node:crypto";
import { XMLParser } from "fast-xml-parser";
import type { ConnectorKind, ConnectorMapping } from "./connector.js";
import { marketEventV1, type Category, type MarketEventV1 } from "./market-event.js";

/** Items read from one feed document. Feeds list newest first; what is beyond this waits for a later poll. */
export const MAX_ITEMS_PER_RUN = 200;
const MAX_EXTERNAL_ID = 128;
const MAX_TITLE = 500;
const MAX_SUMMARY = 4000;
const MAX_URL = 2048;

export class FeedParseError extends Error {
  constructor(readonly reason: "NOT_XML" | "NOT_JSON" | "NOT_A_FEED" | "DOCTYPE_NOT_ALLOWED" | "ITEMS_NOT_FOUND") {
    super(reason);
  }
}

export interface RawItem {
  readonly id?: string | undefined;
  readonly title?: string | undefined;
  readonly summary?: string | undefined;
  readonly published?: string | undefined;
  readonly link?: string | undefined;
}

export interface ParsedFeed {
  readonly events: readonly MarketEventV1[];
  /** Items that could not become an event. */
  readonly skipped: number;
  /** The newest publishedAt among the events, for the connector's cursor. */
  readonly newestPublishedAt: string | undefined;
}

const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@",
  textNodeName: "#text",
  // The five predefined entities only. A document with a DOCTYPE is refused before parsing, so there is no entity a
  // feed could define and nothing to expand.
  processEntities: true,
  htmlEntities: false,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
});

type Node = Record<string, unknown>;
const isNode = (v: unknown): v is Node => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

/** The text of an element: a string, or the text node of an element that also has attributes. */
function text(v: unknown): string | undefined {
  if (typeof v === "string") return v.trim() === "" ? undefined : v.trim();
  if (typeof v === "number") return String(v);
  if (isNode(v)) return text(v["#text"]);
  if (Array.isArray(v)) return text(v[0]);
  return undefined;
}

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Summaries arrive as HTML more often than not: tags out, the common entities decoded, whitespace collapsed. */
export function plainText(html: string): string {
  return html
    .replace(/<[^>]{0,2000}>/g, " ")
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_m, name: string) => ENTITIES[name] ?? " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseXml(body: string): Node {
  if (/<!DOCTYPE/i.test(body)) throw new FeedParseError("DOCTYPE_NOT_ALLOWED");
  let doc: unknown;
  try {
    doc = xml.parse(body);
  } catch {
    throw new FeedParseError("NOT_XML");
  }
  if (!isNode(doc)) throw new FeedParseError("NOT_XML");
  return doc;
}

function rssItems(body: string): RawItem[] {
  const rss = parseXml(body)["rss"];
  const channel = isNode(rss) ? rss["channel"] : undefined;
  if (!isNode(channel)) throw new FeedParseError("NOT_A_FEED");
  return list(channel["item"])
    .filter(isNode)
    .map((item) => ({
      id: text(item["guid"]),
      title: text(item["title"]),
      summary: text(item["description"]),
      published: text(item["pubDate"]) ?? text(item["dc:date"]),
      link: text(item["link"]),
    }));
}

/** Atom: the link with rel="alternate", or the one without a rel. */
function atomLink(links: unknown): string | undefined {
  const nodes = list(links).filter(isNode);
  const pick = nodes.find((l) => l["@rel"] === "alternate") ?? nodes.find((l) => l["@rel"] === undefined);
  return typeof pick?.["@href"] === "string" ? pick["@href"] : undefined;
}

function atomEntries(body: string): Node[] {
  const feed = parseXml(body)["feed"];
  if (!isNode(feed)) throw new FeedParseError("NOT_A_FEED");
  return list(feed["entry"]).filter(isNode);
}

function atomItem(entry: Node): RawItem {
  return {
    id: text(entry["id"]),
    title: text(entry["title"]),
    summary: text(entry["summary"]) ?? text(entry["content"]),
    published: text(entry["updated"]) ?? text(entry["published"]),
    link: atomLink(entry["link"]),
  };
}

/** SEC EDGAR: the accession number is the filing's identity; the form type (8-K, S-1, …) leads the summary. */
function edgarItem(entry: Node): RawItem {
  const item = atomItem(entry);
  const accession = /accession-number=([0-9-]{10,25})/.exec(item.id ?? "")?.[1];
  const category = list(entry["category"]).filter(isNode)[0];
  const form = typeof category?.["@term"] === "string" ? category["@term"] : undefined;
  const summary = item.summary === undefined ? undefined : plainText(item.summary);
  return {
    ...item,
    id: accession ?? item.id,
    summary: form === undefined ? summary : `Form ${form}.${summary === undefined ? "" : ` ${summary}`}`,
  };
}

/** One step of a mapping path: a member name or an array index. The grammar is domain/connector.ts JSON_PATH. */
function steps(path: string): (string | number)[] {
  const out: (string | number)[] = [];
  const token = /\.([A-Za-z_][A-Za-z0-9_-]*)|\[(\d+)\]|\['([^'\\\]]+)'\]/g;
  for (const m of path.slice(1).matchAll(token)) {
    if (m[1] !== undefined) out.push(m[1]);
    else if (m[2] !== undefined) out.push(Number(m[2]));
    else if (m[3] !== undefined) out.push(m[3]);
  }
  return out;
}

export function readPath(root: unknown, path: string): unknown {
  let at: unknown = root;
  for (const step of steps(path)) {
    if (typeof step === "number") at = Array.isArray(at) ? at[step] : undefined;
    else at = isNode(at) && Object.hasOwn(at, step) ? at[step] : undefined;
    if (at === undefined || at === null) return undefined;
  }
  return at;
}

const scalar = (v: unknown): string | undefined =>
  typeof v === "string" ? (v.trim() === "" ? undefined : v.trim()) : typeof v === "number" ? String(v) : undefined;

function jsonItems(body: string, mapping: ConnectorMapping): RawItem[] {
  let doc: unknown;
  try {
    doc = JSON.parse(body);
  } catch {
    throw new FeedParseError("NOT_JSON");
  }
  const items = readPath(doc, mapping["items"] ?? "$");
  if (!Array.isArray(items)) throw new FeedParseError("ITEMS_NOT_FOUND");
  const field = (item: unknown, name: string): string | undefined =>
    mapping[name] === undefined ? undefined : scalar(readPath(item, mapping[name]));
  return items.map((item) => ({
    id: field(item, "externalId"),
    title: field(item, "title"),
    summary: [field(item, "summary"), field(item, "body")].filter((s) => s !== undefined).join("\n\n") || undefined,
    published: field(item, "publishedAt"),
    link: field(item, "url"),
  }));
}

function httpsUrl(link: string | undefined): string | undefined {
  if (link === undefined || link.length > MAX_URL || !URL.canParse(link)) return undefined;
  return new URL(link).protocol === "https:" ? link : undefined;
}

/** FR-CON-03: the item's guid or id, else the SHA-256 of its link. An id too long for the field is hashed as well. */
export function externalId(item: RawItem): string | undefined {
  const id = item.id ?? (item.link === undefined ? undefined : createHash("sha256").update(item.link).digest("hex"));
  if (id === undefined) return undefined;
  return id.length <= MAX_EXTERNAL_ID ? id : createHash("sha256").update(id).digest("hex");
}

function toEvent(item: RawItem, category: Category): MarketEventV1 | undefined {
  const id = externalId(item);
  const title = item.title === undefined ? "" : plainText(item.title).slice(0, MAX_TITLE);
  const at = item.published === undefined ? Number.NaN : Date.parse(item.published);
  if (id === undefined || title === "" || Number.isNaN(at)) return undefined;
  const summary = item.summary === undefined ? "" : plainText(item.summary).slice(0, MAX_SUMMARY);
  const url = httpsUrl(item.link);
  const parsed = marketEventV1.safeParse({
    externalId: id,
    category,
    title,
    publishedAt: new Date(at).toISOString(),
    ...(summary === "" ? {} : { summary }),
    ...(url === undefined ? {} : { url }),
  });
  return parsed.success ? parsed.data : undefined;
}

export function parseFeed(
  kind: ConnectorKind,
  body: string,
  category: Category,
  mapping: ConnectorMapping | null,
): ParsedFeed {
  let raw: RawItem[];
  if (kind === "RSS") raw = rssItems(body);
  else if (kind === "ATOM") raw = atomEntries(body).map(atomItem);
  else if (kind === "SEC_EDGAR_ATOM") raw = atomEntries(body).map(edgarItem);
  else raw = jsonItems(body, mapping ?? {});
  const considered = raw.slice(0, MAX_ITEMS_PER_RUN);
  const events: MarketEventV1[] = [];
  const seen = new Set<string>();
  for (const item of considered) {
    const event = toEvent(item, category);
    // The same id twice in one document is one item.
    if (event === undefined || seen.has(event.externalId)) continue;
    seen.add(event.externalId);
    events.push(event);
  }
  const newest = events
    .map((e) => e.publishedAt)
    .sort()
    .at(-1);
  return { events, skipped: considered.length - events.length, newestPublishedAt: newest };
}
