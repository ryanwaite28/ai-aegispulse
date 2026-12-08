// FR-CON-01: the rules a connector must meet before it is stored. Pure.
import { describe, expect, it } from "vitest";
import { checkInterval, checkMapping, feedTarget, JSON_PATH, nextRunAfterUpdate, type Connector } from "./connector.js";

const detail = (fn: () => unknown): { code?: string | undefined; field?: string | undefined } => {
  try {
    fn();
  } catch (e: unknown) {
    const err = e as { code: string; details?: { field: string }[] };
    return { code: err.code, field: err.details?.[0]?.field };
  }
  return {};
};

const FEED_MAPPING = { items: "$.data.items", title: "$.headline", publishedAt: "$.published" };

describe("connector rules (FR-CON-01)", () => {
  it("FR-CON-01 an https feed URL is accepted and its host becomes the allowlist", () => {
    expect(feedTarget("https://Feeds.Example.com/rss.xml?x=1#top")).toEqual({
      url: "https://feeds.example.com/rss.xml?x=1",
      allowedHosts: ["feeds.example.com"],
    });
  });

  it.each([
    ["http://feeds.example.com/rss.xml", "plain http"],
    ["ftp://feeds.example.com/rss.xml", "another scheme"],
    ["https://user:pw@feeds.example.com/rss.xml", "credentials"],
    ["https://feeds.example.com:8443/rss.xml", "another port"],
    ["https://127.0.0.1/rss.xml", "an IPv4 literal"],
    ["https://2130706433/rss.xml", "a decimal address"],
    ["https://[::1]/rss.xml", "an IPv6 literal"],
    ["https://localhost/rss.xml", "a name without a dot"],
    ["not a url", "no URL at all"],
  ])("FR-CON-01 the URL %s is rejected (%s)", (url) => {
    expect(detail(() => feedTarget(url))).toEqual({ code: "VALIDATION_ERROR", field: "url" });
  });

  it("FR-CON-01 the interval is 15 to 1440 whole minutes", () => {
    expect([checkInterval(15), checkInterval(1440)]).toEqual([15, 1440]);
    for (const minutes of [14, 1441, 0, -15, 15.5, Number.NaN]) {
      expect(detail(() => checkInterval(minutes))).toEqual({
        code: "VALIDATION_ERROR",
        field: "schedule.intervalMinutes",
      });
    }
  });

  it("FR-CON-01 a JSON_FEED needs a mapping with items, title and publishedAt; the XML kinds take none", () => {
    expect(checkMapping("JSON_FEED", { ...FEED_MAPPING, url: "$['link']", externalId: "$.ids[0]" })).toEqual({
      ...FEED_MAPPING,
      url: "$['link']",
      externalId: "$.ids[0]",
    });
    expect(detail(() => checkMapping("JSON_FEED", undefined))).toEqual({ code: "VALIDATION_ERROR", field: "mapping" });
    expect(detail(() => checkMapping("JSON_FEED", { items: "$.items", title: "$.title" }))).toEqual({
      code: "VALIDATION_ERROR",
      field: "mapping.publishedAt",
    });
    expect(detail(() => checkMapping("JSON_FEED", { ...FEED_MAPPING, severity: "$.sev" }))).toEqual({
      code: "VALIDATION_ERROR",
      field: "mapping.severity",
    });
    for (const kind of ["RSS", "ATOM", "SEC_EDGAR_ATOM"] as const) {
      expect(checkMapping(kind, undefined)).toBeNull();
      expect(checkMapping(kind, {})).toBeNull();
      expect(detail(() => checkMapping(kind, FEED_MAPPING))).toEqual({ code: "VALIDATION_ERROR", field: "mapping" });
    }
  });

  it("FR-CON-01 a mapping path names one place: no wildcard, filter, slice or recursive descent", () => {
    for (const ok of ["$", "$.a", "$.a_b.c-d", "$.items[0]", "$['odd key'].x", "$.a[12].b"]) {
      expect(JSON_PATH.test(ok), ok).toBe(true);
    }
    const refused = [
      "",
      "a.b",
      "$..a",
      "$.*",
      "$.a[*]",
      "$.a[?(@.x)]",
      "$.a[0:2]",
      "$.a[-1]",
      "$.a[01]",
      "$.a.",
      "$.a['b']']",
    ];
    for (const bad of refused) {
      expect(JSON_PATH.test(bad), bad).toBe(false);
      expect(detail(() => checkMapping("JSON_FEED", { ...FEED_MAPPING, title: bad }))).toEqual({
        code: "VALIDATION_ERROR",
        field: "mapping.title",
      });
    }
    expect(detail(() => checkMapping("JSON_FEED", { ...FEED_MAPPING, title: `$.${"a".repeat(200)}` })).code).toBe(
      "VALIDATION_ERROR",
    );
  });

  it("FR-CON-01 a change reschedules only when it should", () => {
    const now = new Date("2026-12-08T12:00:00Z");
    const current = {
      status: "ACTIVE",
      url: "https://feeds.example.com/a",
      schedule: { intervalMinutes: 60 },
      lastRunAt: "2026-12-08T11:30:00.000Z",
      nextRunAt: "2026-12-08T12:30:00.000Z",
    } as Connector;
    const same = { status: "ACTIVE", url: current.url, intervalMinutes: 60 } as const;
    expect(nextRunAfterUpdate(current, same, now).toISOString()).toBe("2026-12-08T12:30:00.000Z");
    // A new interval counts from the last run.
    expect(nextRunAfterUpdate(current, { ...same, intervalMinutes: 15 }, now).toISOString()).toBe(
      "2026-12-08T11:45:00.000Z",
    );
    // A new URL, and a connector that becomes ACTIVE again, run at the next poll.
    expect(nextRunAfterUpdate(current, { ...same, url: "https://feeds.example.com/b" }, now)).toEqual(now);
    expect(nextRunAfterUpdate({ ...current, status: "PAUSED_ERROR" }, same, now)).toEqual(now);
    expect(nextRunAfterUpdate({ ...current, status: "DISABLED" }, same, now)).toEqual(now);
    // Disabling leaves the schedule alone; a connector that never ran keeps its first run time.
    expect(nextRunAfterUpdate(current, { ...same, status: "DISABLED" }, now).toISOString()).toBe(current.nextRunAt);
    expect(
      nextRunAfterUpdate({ ...current, lastRunAt: null }, { ...same, intervalMinutes: 15 }, now).toISOString(),
    ).toBe(current.nextRunAt);
  });
});
