// Which names an event mentions (FR-EVT-03, ADR-0028). Pure: the payload in, the mentions to resolve out.
const MAX_MENTIONS = 50; // FR-COR-03, and the market event's own bound
const MAX_MENTION_LENGTH = 500;
const TICKER = /^[A-Z.]{1,10}$/;

export interface Mentions {
  readonly mentions: string[];
  readonly tickers: string[];
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** `mentionedEntities` (names, ≤ 50, ≤ 500 characters each) and `tickers` of a payload, trimmed and without repeats. */
export function mentionsOf(payload: Record<string, unknown>): Mentions {
  const mentions = [...new Set(strings(payload["mentionedEntities"]).map((m) => m.trim()))]
    .filter((m) => m !== "" && m.length <= MAX_MENTION_LENGTH)
    .slice(0, MAX_MENTIONS);
  const tickers = [...new Set(strings(payload["tickers"]).map((t) => t.trim().toUpperCase()))]
    .filter((t) => TICKER.test(t))
    .slice(0, MAX_MENTIONS);
  return { mentions, tickers };
}
