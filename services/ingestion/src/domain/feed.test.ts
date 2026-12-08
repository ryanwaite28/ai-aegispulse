// FR-CON-03: feed fixtures (synthetic, shaped like real feeds; nothing is fetched) become AEGIS_MARKET_EVENT_V1 events.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildConnectorEnvelope, connectorIdempotencyKey } from "./envelope-builder.js";
import { externalId, FeedParseError, MAX_ITEMS_PER_RUN, parseFeed, plainText, readPath } from "./feed.js";
import { marketEventV1 } from "./market-event.js";

const fixture = (name: string): string =>
  readFileSync(new URL(`../../tests/fixtures/feeds/${name}`, import.meta.url), "utf8");
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const reason = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e: unknown) {
    return e instanceof FeedParseError ? e.reason : `other: ${String(e)}`;
  }
  return "no error";
};
const MAPPING = {
  items: "$.data.alerts",
  externalId: "$.ref",
  title: "$.headline",
  publishedAt: "$.published",
  url: "$.links.web",
  summary: "$.detail.short",
  body: "$.detail['long']",
};

describe("feed normalization (FR-CON-03)", () => {
  it("FR-CON-03 RSS 2.0: guid or SHA-256 of the link, dates to ISO, HTML out of the summary, bad items skipped", () => {
    const feed = parseFeed("RSS", fixture("rss.xml"), "REGULATION_PUBLISHED", null);
    expect(feed.events).toEqual([
      {
        externalId: "press-2026-231",
        category: "REGULATION_PUBLISHED",
        title: "Regulator issues cease and desist order against Northwind Capital",
        summary: "The order takes effect immediately & covers all retail accounts.",
        publishedAt: "2026-12-07T14:30:00.000Z",
        url: "https://regulator.example.org/press/2026-231",
        version: 1,
      },
      {
        externalId: sha256("https://regulator.example.org/press/2026-230"),
        category: "REGULATION_PUBLISHED",
        title: "Consultation opens on liquidity reporting",
        summary: "Comments are due by 31 January.",
        publishedAt: "2026-12-04T08:00:00.000Z",
        url: "https://regulator.example.org/press/2026-230",
        version: 1,
      },
      // An http link is not a URL the platform stores; the item itself is kept.
      {
        externalId: "speech-44",
        category: "REGULATION_PUBLISHED",
        title: "Speech: market structure after T+1",
        publishedAt: "2026-12-01T10:00:00.000Z",
        version: 1,
      },
    ]);
    // No date, no title, and a guid seen before in the same document.
    expect(feed.skipped).toBe(3);
    expect(feed.newestPublishedAt).toBe("2026-12-07T14:30:00.000Z");
    for (const event of feed.events) expect(marketEventV1.safeParse(event).success).toBe(true);
  });

  it("FR-CON-03 Atom: entry id, the alternate link, updated or published, summary or content", () => {
    const feed = parseFeed("ATOM", fixture("atom.xml"), "MARKET_ALERT", null);
    expect(feed.events).toEqual([
      {
        externalId: "urn:example:exchange:notice:9001",
        category: "MARKET_ALERT",
        title: "Trading halt: ACMH &mdash; pending news",
        summary: "Trading in ACMH is halted.",
        publishedAt: "2026-12-08T07:45:00.000Z",
        url: "https://exchange.example.org/notices/9001",
        version: 1,
      },
      {
        externalId: "urn:example:exchange:notice:9000",
        category: "MARKET_ALERT",
        title: "Index rebalance effective 15 December",
        summary: "Twelve constituents change.",
        publishedAt: "2026-12-05T16:00:00.000Z",
        url: "https://exchange.example.org/notices/9000",
        version: 1,
      },
    ]);
    expect(feed.skipped).toBe(0);
  });

  it("FR-CON-03 SEC EDGAR Atom: the accession number is the id and the form type leads the summary", () => {
    const feed = parseFeed("SEC_EDGAR_ATOM", fixture("edgar.atom.xml"), "COMPLIANCE_DISCLOSURE", null);
    expect(feed.events.map((e) => [e.externalId, e.title, e.publishedAt])).toEqual([
      ["0001999001-26-000042", "8-K - Acme Holdings Inc (0001999001) (Filer)", "2026-12-08T16:58:12.000Z"],
      ["0001999002-26-000007", "S-1 - Globex Robotics Corp (0001999002) (Filer)", "2026-12-08T16:40:00.000Z"],
    ]);
    expect(feed.events[0]?.summary).toBe(
      "Form 8-K. Filed: 2026-12-08 AccNo: 0001999001-26-000042 Size: 41 KB Item 1.01: Entry into a Material Definitive Agreement",
    );
    expect(feed.events[0]?.url).toMatch(/^https:\/\/www\.sec\.example\.org\/Archives\//);
  });

  it("FR-CON-03 JSON feed: every field comes through the connector's mapping", () => {
    const feed = parseFeed("JSON_FEED", fixture("feed.json"), "MARKET_ALERT", MAPPING);
    expect(feed.events).toEqual([
      {
        externalId: "ALERT-7781",
        category: "MARKET_ALERT",
        title: "Unusual volume in ACMH options",
        summary: "Volume is nine times the 30-day average. Calls expiring Friday lead the move.",
        publishedAt: "2026-12-08T08:55:00.000Z",
        url: "https://alerts.example.org/a/7781",
        version: 1,
      },
      {
        externalId: "7780",
        category: "MARKET_ALERT",
        title: "Halt lifted in GLBX",
        summary: "Trading resumed at 08:10.",
        publishedAt: "2026-12-08T08:10:00.000Z",
        version: 1,
      },
    ]);
    expect(feed.skipped).toBe(2);
    expect(
      reason(() => parseFeed("JSON_FEED", fixture("feed.json"), "MARKET_ALERT", { ...MAPPING, items: "$.data" })),
    ).toBe("ITEMS_NOT_FOUND");
  });

  it("FR-CON-03 a mapping path reads own members and indexes only", () => {
    const doc = { a: { "odd key": [10, { b: "x" }] }, n: null };
    expect(readPath(doc, "$")).toBe(doc);
    expect(readPath(doc, "$.a['odd key'][1].b")).toBe("x");
    expect(readPath(doc, "$.a['odd key'][0]")).toBe(10);
    expect(readPath(doc, "$.a['odd key'][5]")).toBeUndefined();
    expect(readPath(doc, "$.n.x")).toBeUndefined();
    expect(readPath(doc, "$.missing.deeper")).toBeUndefined();
    // Inherited members are not data.
    expect(readPath(doc, "$.constructor")).toBeUndefined();
    expect(readPath(doc, "$.a.__proto__")).toBeUndefined();
    expect(readPath([1, 2], "$.length")).toBeUndefined();
  });

  it("FR-CON-03 a document of the wrong kind fails the run; a DOCTYPE is refused before parsing", () => {
    expect(reason(() => parseFeed("RSS", fixture("atom.xml"), "MARKET_ALERT", null))).toBe("NOT_A_FEED");
    expect(reason(() => parseFeed("ATOM", fixture("rss.xml"), "MARKET_ALERT", null))).toBe("NOT_A_FEED");
    expect(reason(() => parseFeed("ATOM", "<html><body>Sign in</body></html>", "MARKET_ALERT", null))).toBe(
      "NOT_A_FEED",
    );
    expect(reason(() => parseFeed("JSON_FEED", "<rss/>", "MARKET_ALERT", MAPPING))).toBe("NOT_JSON");
    const bomb = `<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;">]><rss><channel><item><title>&lol2;</title></item></channel></rss>`;
    expect(reason(() => parseFeed("RSS", bomb, "MARKET_ALERT", null))).toBe("DOCTYPE_NOT_ALLOWED");
    const external = `<!doctype rss [<!ENTITY x SYSTEM "file:///etc/passwd">]><rss><channel/></rss>`;
    expect(reason(() => parseFeed("RSS", external, "MARKET_ALERT", null))).toBe("DOCTYPE_NOT_ALLOWED");
    // An empty feed is a feed.
    expect(parseFeed("RSS", "<rss><channel><title>t</title></channel></rss>", "MARKET_ALERT", null)).toEqual({
      events: [],
      skipped: 0,
      newestPublishedAt: undefined,
    });
  });

  it("FR-CON-03 long ids are hashed, long text is cut, and one document yields at most 200 items", () => {
    const long = "x".repeat(300);
    expect(externalId({ id: long })).toBe(sha256(long));
    expect(externalId({ id: "short" })).toBe("short");
    expect(externalId({ link: "https://a.example.org/1" })).toBe(sha256("https://a.example.org/1"));
    expect(externalId({})).toBeUndefined();
    const items = Array.from(
      { length: MAX_ITEMS_PER_RUN + 25 },
      (_, n) =>
        `<item><guid>g-${String(n)}</guid><title>${"T".repeat(700)}</title><description>${"s".repeat(5000)}</description><pubDate>Mon, 07 Dec 2026 14:30:00 GMT</pubDate></item>`,
    ).join("");
    const feed = parseFeed("RSS", `<rss><channel>${items}</channel></rss>`, "MARKET_ALERT", null);
    expect(feed.events).toHaveLength(MAX_ITEMS_PER_RUN);
    expect(feed.events[0]?.title).toHaveLength(500);
    expect(feed.events[0]?.summary).toHaveLength(4000);
    expect(plainText("<a href='x'>one</a>\n\n<br/>two &lt;3 &amp; more&nbsp;")).toBe("one two <3 & more");
  });

  it("FR-CON-03 the envelope: connector source, the webhook path's event type and key shape, no delivery pointers", () => {
    const [event] = parseFeed("RSS", fixture("rss.xml"), "REGULATION_PUBLISHED", null).events;
    if (event === undefined) throw new Error("fixture has no item");
    expect(connectorIdempotencyKey("sec-press", event)).toBe("connector:sec-press:press-2026-231:v1");
    const envelope = buildConnectorEnvelope({
      eventId: "01939c6e-0000-7000-8000-000000000001",
      correlationId: "corr-1",
      tenantId: "7b0e6f1c-0000-4000-8000-000000000001",
      connectorId: "7b0e6f1c-0000-4000-8000-000000000002",
      connectorKey: "sec-press",
      fetchedAt: "2026-12-08T10:00:00.000Z",
      producer: "ingestion@test",
      trustLevel: "TRUSTED",
      event,
    });
    expect(envelope).toMatchObject({
      eventType: "external.regulatory.published",
      source: "connector:sec-press",
      causationId: null,
      occurredAt: "2026-12-07T14:30:00.000Z",
      ingestedAt: "2026-12-08T10:00:00.000Z",
      idempotencyKey: "connector:sec-press:press-2026-231:v1",
      classification: { sensitivity: "UNCLASSIFIED", status: "INGESTED", source_trust_level: "TRUSTED" },
      payload: {
        externalId: "press-2026-231",
        category: "REGULATION_PUBLISHED",
        connectorId: "7b0e6f1c-0000-4000-8000-000000000002",
        url: "https://regulator.example.org/press/2026-231",
      },
    });
    expect(Object.keys(envelope.payload)).not.toEqual(
      expect.arrayContaining(["deliveryId", "rawStorageKey", "sha256"]),
    );
    expect(envelope.classification).not.toHaveProperty("publisher_stated_severity");
  });
});
