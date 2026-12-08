// Stage 2 (FR-CLS-03..05, §1.4.3). Pure: which text of an archived event the scanner is shown, and what a scan result
// does to the event's classification. Elevate-only: a result can raise sensitivity and severity and add categories,
// and it counts only at or above the resolver's confidence floor. Nothing here can lower a value.
import { AI_MIN_CONFIDENCE, resolveSeverity } from "./severity-resolver.js";
import { maxSensitivity, type Category, type Sensitivity, type Severity } from "./severity.js";

/** The text fields of a payload (already redacted by Stage 1) that are worth scanning. */
export const TEXT_FIELDS = ["title", "summary", "body", "textExcerpt"] as const;
/** The largest text an event carries is a 64 KiB webhook body; a longer field is cut, never refused. */
export const MAX_FIELD_CHARS = 65_536;

/** Redacted text fields only: never the payload itself (FR-CLS-03). Empty when there is nothing to read. */
export function scanFields(payload: Readonly<Record<string, unknown>>): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const name of TEXT_FIELDS) {
    const value = payload[name];
    if (typeof value === "string" && value.trim() !== "") fields[name] = value.slice(0, MAX_FIELD_CHARS);
  }
  return fields;
}

export interface ScanResult {
  readonly sensitivity: Sensitivity;
  readonly categories: readonly Category[];
  readonly severity: Severity;
  readonly confidence: number;
  readonly classifierVersion: string;
}

export interface Stage2Input {
  /** The Stage 1 severity (the RULES entry of the classification history). */
  readonly ruleSeverity: Severity;
  readonly sensitivity: Sensitivity;
  readonly categories: readonly Category[];
  readonly publisher: Severity | null;
  readonly trustedSource: boolean;
}

export interface Stage2Outcome {
  /** Whether the result was confident enough to count (§1.4.3). */
  readonly counted: boolean;
  readonly sensitivity: Sensitivity;
  readonly categories: Category[];
  readonly algorithm: Severity;
  readonly final: Severity;
  readonly source: "RULES" | "AI_SCANNER";
}

export function applyScan(current: Stage2Input, scan: ScanResult): Stage2Outcome {
  const counted = scan.confidence >= AI_MIN_CONFIDENCE;
  const resolution = resolveSeverity({
    rule: current.ruleSeverity,
    ai: { severity: scan.severity, confidence: scan.confidence },
    publisher: current.publisher,
    trustedSource: current.trustedSource,
  });
  return {
    counted,
    sensitivity: counted ? maxSensitivity(current.sensitivity, scan.sensitivity) : current.sensitivity,
    categories: counted
      ? [...new Set([...current.categories, ...scan.categories])].sort((a, b) => a.localeCompare(b))
      : [...current.categories],
    algorithm: resolution.algorithm,
    final: resolution.final,
    source: resolution.source === "AI_SCANNER" ? "AI_SCANNER" : "RULES",
  };
}
