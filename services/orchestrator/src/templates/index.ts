// Notification templates N-01…N-07 (FR-NOTIF-02), verbatim from PROJECT.md §2. `{name}` is a variable of the
// request's `vars` (contract: notification.requested.v1.schema.json) or `{consoleUrl}`, which the dispatcher fills
// from configuration. A template may name only the variables listed with it: ids, labels, counts and names of
// organisations. No template has a place for a person's name, an e-mail address, payload text or a secret, and
// templates.test.ts fails when one is added (FR-NOTIF-01).
export const TEMPLATE_IDS = ["N-01", "N-02", "N-03", "N-04", "N-05", "N-06", "N-07"] as const;
export type TemplateId = (typeof TEMPLATE_IDS)[number];

export interface Template {
  readonly title: string;
  readonly body: string;
  /** The request's variables this template uses. All are required. */
  readonly vars: readonly string[];
  /**
   * A placeholder the dispatcher fills by a lookup: `{name}` gets the display name of the entity whose id is the
   * request's `from` variable (registry.getEntityNames, which never returns a person's name). Without a name it is
   * the request's own `name` variable (producers that predate the lookup) or, last, the id.
   */
  readonly lookup?: { readonly name: string; readonly from: string };
}

export const TEMPLATES: Readonly<Record<TemplateId, Template>> = {
  "N-01": {
    title: "Critical case escalated",
    body: "AegisPulse ⚠ CRITICAL case {caseNumber} ({type}) for {entityName} — policy score {policyScore}. {consoleUrl}/cases/{caseId}",
    vars: ["caseId", "caseNumber", "type", "policyScore"],
    lookup: { name: "entityName", from: "entityId" },
  },
  "N-02": {
    // Fixed titles carry no values; it fires on either condition, so the title says "or" (owner report 2026-12-21:
    // "RESTRICTED/CRITICAL" over a CONFIDENTIAL/CRITICAL body read as restricted data).
    title: "Event classified RESTRICTED or CRITICAL",
    body: "Event {eventType} from {source} classified {sensitivity}/{finalSeverity}. {consoleUrl}/events/{eventId}",
    vars: ["eventId", "eventType", "source", "sensitivity", "finalSeverity"],
  },
  "N-03": {
    title: "File quarantined",
    body: "File {fileId} quarantined ({reason}) for tenant {tenantSlug}.",
    vars: ["fileId", "reason", "tenantSlug"],
  },
  "N-04": {
    title: "Dead-letter spike",
    body: "{count} dead letters on {queue} in {window}.",
    vars: ["count", "queue", "window"],
  },
  "N-05": {
    title: "Connector auto-paused",
    body: "Connector {connectorKey} paused after {failures} failures.",
    vars: ["connectorKey", "failures"],
  },
  "N-06": {
    title: "Audit chain verification failed",
    body: "Audit chain broken for tenant {tenantSlug} at seq {seq}.",
    vars: ["tenantSlug", "seq"],
  },
  "N-07": {
    title: "Drift detected",
    body: "{metric} drift {value} (threshold {threshold}) for {scope}.",
    vars: ["metric", "value", "threshold", "scope"],
  },
};
