// ADR-0028: which names and tickers of a payload are resolved.
import { describe, expect, it } from "vitest";
import { mentionsOf } from "./mentions.js";

describe("mentions of an event (ADR-0028, FR-EVT-03)", () => {
  it("ADR-0028 names are trimmed and de-duplicated, tickers upper-cased and checked; at most 50 of each", () => {
    expect(
      mentionsOf({
        mentionedEntities: [" ACME Holdings", "ACME Holdings", "", 7, "x".repeat(501), "Globex"],
        tickers: ["acmh", "ACMH", "BRK.B", "TOO-LONG-TICKER", 3],
      }),
    ).toEqual({ mentions: ["ACME Holdings", "Globex"], tickers: ["ACMH", "BRK.B"] });
    const many = Array.from({ length: 60 }, (_, n) => `Entity ${String(n)}`);
    expect(mentionsOf({ mentionedEntities: many }).mentions).toHaveLength(50);
    expect(mentionsOf({})).toEqual({ mentions: [], tickers: [] });
    expect(mentionsOf({ mentionedEntities: "ACME" })).toEqual({ mentions: [], tickers: [] });
  });
});
