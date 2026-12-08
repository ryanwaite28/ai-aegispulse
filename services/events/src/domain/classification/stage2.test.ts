import { describe, expect, it } from "vitest";
import { SENSITIVITIES, SEVERITIES, type Sensitivity, type Severity } from "./severity.js";
import { applyScan, MAX_FIELD_CHARS, scanFields, type ScanResult, type Stage2Input } from "./stage2.js";

const current = (over: Partial<Stage2Input> = {}): Stage2Input => ({
  ruleSeverity: "MEDIUM",
  sensitivity: "CONFIDENTIAL",
  categories: ["REGULATORY"],
  publisher: null,
  trustedSource: false,
  ...over,
});
const scan = (over: Partial<ScanResult> = {}): ScanResult => ({
  sensitivity: "CONFIDENTIAL",
  categories: [],
  severity: "LOW",
  confidence: 0.9,
  classifierVersion: "sensitivity-stub-v0",
  ...over,
});
const rank = (s: Severity): number => SEVERITIES.indexOf(s);
const tier = (s: Sensitivity): number => SENSITIVITIES.indexOf(s);

describe("Stage 2 (FR-CLS-03, FR-CLS-05)", () => {
  it("FR-CLS-03 only redacted text fields are sent: strings with content, cut to the field limit", () => {
    expect(
      scanFields({
        title: "A rule",
        summary: "   ",
        body: "x".repeat(MAX_FIELD_CHARS + 10),
        textExcerpt: 42,
        accountNumber: "****1234",
        nested: { body: "never sent" },
      }),
    ).toEqual({ title: "A rule", body: "x".repeat(MAX_FIELD_CHARS) });
    expect(scanFields({ amount: "10.00" })).toEqual({});
  });

  it("FR-CLS-05 a confident result raises severity and sensitivity and adds categories; the source becomes AI_SCANNER", () => {
    const out = applyScan(
      current(),
      scan({ severity: "CRITICAL", sensitivity: "RESTRICTED", categories: ["MNPI", "FINANCIAL"] }),
    );
    expect(out).toEqual({
      counted: true,
      sensitivity: "RESTRICTED",
      categories: ["FINANCIAL", "MNPI", "REGULATORY"],
      algorithm: "CRITICAL",
      final: "CRITICAL",
      source: "AI_SCANNER",
    });
  });

  it("FR-CLS-05 a result below 0.60 changes nothing and the source stays RULES", () => {
    const out = applyScan(
      current(),
      scan({ severity: "CRITICAL", sensitivity: "RESTRICTED", categories: ["MNPI"], confidence: 0.59 }),
    );
    expect(out).toEqual({
      counted: false,
      sensitivity: "CONFIDENTIAL",
      categories: ["REGULATORY"],
      algorithm: "MEDIUM",
      final: "MEDIUM",
      source: "RULES",
    });
  });

  it("FR-CLS-05 a trusted publisher's severity still counts after the scan; an untrusted one does not", () => {
    const quiet = scan({ severity: "LOW" });
    expect(applyScan(current({ publisher: "CRITICAL", trustedSource: true }), quiet).final).toBe("CRITICAL");
    expect(applyScan(current({ publisher: "CRITICAL", trustedSource: false }), quiet).final).toBe("MEDIUM");
  });

  it("FR-CLS-05 elevate-only, exhaustively: no scan result lowers severity or sensitivity or removes a category", () => {
    for (const ruleSeverity of SEVERITIES) {
      for (const sensitivity of SENSITIVITIES) {
        for (const aiSeverity of SEVERITIES) {
          for (const aiSensitivity of SENSITIVITIES) {
            for (const confidence of [0, 0.59, 0.6, 1]) {
              const before = current({ ruleSeverity, sensitivity, categories: ["PII", "SECRET"] });
              const out = applyScan(before, scan({ severity: aiSeverity, sensitivity: aiSensitivity, confidence }));
              expect(rank(out.algorithm)).toBeGreaterThanOrEqual(rank(ruleSeverity));
              expect(rank(out.final)).toBeGreaterThanOrEqual(rank(out.algorithm));
              expect(tier(out.sensitivity)).toBeGreaterThanOrEqual(tier(sensitivity));
              expect(out.categories).toEqual(expect.arrayContaining(["PII", "SECRET"]));
            }
          }
        }
      }
    }
  });
});
