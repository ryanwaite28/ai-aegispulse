// FR-NOTIF-02: the seven templates, rendered (snapshots), and the lint that keeps personal data out of them.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { messageId, priority, render, requestOf, type NotificationRequest } from "../domain/notification.js";
import { TEMPLATE_IDS, TEMPLATES, type TemplateId } from "./index.js";

const CONSOLE = "https://console.example.org/";
const SAMPLES: Readonly<Record<TemplateId, Record<string, string | number>>> = {
  "N-01": {
    caseId: "0b9f6c1e-1111-4222-8333-444455556666",
    caseNumber: "CASE-2026-000042",
    type: "TRANSACTION_RISK",
    entityName: "Acme Holdings Inc",
    policyScore: 91,
  },
  "N-02": {
    eventId: "0b9f6c1e-aaaa-4bbb-8ccc-ddddeeeeffff",
    eventType: "external.regulatory.published",
    source: "connector:sec-press",
    sensitivity: "CONFIDENTIAL",
    finalSeverity: "CRITICAL",
  },
  "N-03": {
    fileId: "0b9f6c1e-1234-4abc-8def-0123456789ab",
    reason: "MALWARE:Eicar-Test-Signature",
    tenantSlug: "acme",
  },
  "N-04": { count: 14, queue: "events.archive.q.dlq", window: "5 min" },
  "N-05": { connectorKey: "sec-press", failures: 5 },
  "N-06": { tenantSlug: "acme", seq: 1042 },
  "N-07": { metric: "confidence_drop", value: 0.31, threshold: 0.2, scope: "sensitivity-clf-v1.0.0" },
};
const request = (templateId: TemplateId, severity: NotificationRequest["severity"] = "HIGH"): NotificationRequest => ({
  templateId,
  severity,
  notificationKey: `${templateId}:sample`,
  vars: SAMPLES[templateId],
});

describe("notification templates (FR-NOTIF-02)", () => {
  it("FR-NOTIF-02 every template renders to its text from PROJECT.md", () => {
    const rendered = Object.fromEntries(TEMPLATE_IDS.map((id) => [id, render(request(id), CONSOLE).message]));
    expect(rendered).toMatchInlineSnapshot(`
      {
        "N-01": "AegisPulse ⚠ CRITICAL case CASE-2026-000042 (TRANSACTION_RISK) for Acme Holdings Inc — policy score 91. https://console.example.org/cases/0b9f6c1e-1111-4222-8333-444455556666",
        "N-02": "Event external.regulatory.published from connector:sec-press classified CONFIDENTIAL/CRITICAL. https://console.example.org/events/0b9f6c1e-aaaa-4bbb-8ccc-ddddeeeeffff",
        "N-03": "File 0b9f6c1e-1234-4abc-8def-0123456789ab quarantined (MALWARE:Eicar-Test-Signature) for tenant acme.",
        "N-04": "14 dead letters on events.archive.q.dlq in 5 min.",
        "N-05": "Connector sec-press paused after 5 failures.",
        "N-06": "Audit chain broken for tenant acme at seq 1042.",
        "N-07": "confidence_drop drift 0.31 (threshold 0.2) for sensitivity-clf-v1.0.0.",
      }
    `);
    expect(TEMPLATE_IDS.map((id) => TEMPLATES[id].title)).toMatchInlineSnapshot(`
      [
        "Critical case escalated",
        "Event classified RESTRICTED or CRITICAL",
        "File quarantined",
        "Dead-letter spike",
        "Connector auto-paused",
        "Audit chain verification failed",
        "Drift detected",
      ]
    `);
  });

  it("FR-NOTIF-01 template lint: only the contract's variables, and none that could carry personal data, text or a secret", () => {
    const schema = JSON.parse(
      readFileSync(
        new URL("../../../../packages/contracts/events/notification.requested.v1.schema.json", import.meta.url),
        "utf8",
      ),
    ) as {
      allOf: {
        if: { properties: { templateId: { const: string } } };
        then: { properties: { vars: { required: string[]; properties: Record<string, unknown> } } };
      }[];
    };
    const contract = Object.fromEntries(
      schema.allOf.map((rule) => [rule.if.properties.templateId.const, rule.then.properties.vars.required]),
    );
    const declared = Object.fromEntries(
      schema.allOf.map((rule) => [
        rule.if.properties.templateId.const,
        Object.keys(rule.then.properties.vars.properties),
      ]),
    );
    const forbidden =
      /mail|phone|password|secret|token|key$|body|text|payload|summary|title|firstname|lastname|username|ssn|iban|card|address/i;
    for (const id of TEMPLATE_IDS) {
      const template = TEMPLATES[id];
      const used = [...template.body.matchAll(/\{([A-Za-z]+)\}/g)].map((m) => m[1] ?? "");
      // Every placeholder is a declared variable, the looked-up name or the console link; every declared one is used.
      const lookedUp = template.lookup?.name;
      expect(used.filter((name) => name !== "consoleUrl" && name !== lookedUp).sort(), id).toEqual(
        [...template.vars].sort(),
      );
      if (template.lookup !== undefined) {
        // The lookup's id and its legacy name variable are optional contract variables of this template.
        expect(used, id).toContain(template.lookup.name);
        expect(declared[id], id).toEqual(expect.arrayContaining([template.lookup.from, template.lookup.name]));
      }
      // The declared variables are exactly the contract's required ones for this template.
      expect([...template.vars].sort(), id).toEqual([...(contract[id] ?? [])].sort());
      for (const name of [...used, ...template.vars]) {
        // connectorKey is the one name ending in "key": it is the connector's public slug, not key material.
        if (name === "connectorKey") continue;
        expect(forbidden.test(name), `${id} names {${name}}`).toBe(false);
      }
      expect(template.title).not.toMatch(/\{/);
    }
    expect(Object.keys(contract).sort()).toEqual([...TEMPLATE_IDS]);
  });

  it("FR-NOTIF-01 priority: CRITICAL 5, HIGH 4, everything else 3; the severity and template are the tags", () => {
    expect((["CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO"] as const).map(priority)).toEqual([5, 4, 3, 3, 3]);
    expect(render(request("N-05", "MEDIUM"), CONSOLE)).toMatchObject({ priority: 3, tags: ["N-05", "medium"] });
    expect(render(request("N-01", "CRITICAL"), CONSOLE).priority).toBe(5);
  });

  it("FR-NOTIF-01 the message id is the UUIDv5 of the key: stable, and different for another key", () => {
    const id = messageId("N-05:7b0e6f1c-0000-4000-8000-000000000002:2026-12-08T10:00:00.000Z");
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(messageId("N-05:7b0e6f1c-0000-4000-8000-000000000002:2026-12-08T10:00:00.000Z")).toBe(id);
    expect(messageId("N-05:another")).not.toBe(id);
    expect(render(request("N-05"), CONSOLE).id).toBe(messageId("N-05:sample"));
  });

  it("FR-NOTIF-01 a value cannot add lines, control characters, more placeholders or a link of its own", () => {
    const hostile = requestOf({
      templateId: "N-03",
      severity: "HIGH",
      notificationKey: "k",
      vars: {
        fileId: "{consoleUrl}/x\r\nTitle: injected second line",
        reason: "r".repeat(500),
        tenantSlug: "acme\u0000\u001b[31m",
        consoleUrl: "https://evil.example.net",
        extra: "ignored",
      },
    });
    const push = render(hostile, CONSOLE);
    expect(push.message).toBe(
      `File {consoleUrl}/x Title: injected second line quarantined (${"r".repeat(200)}) for tenant acme [31m.`,
    );
    expect(push.message).not.toContain("evil.example.net");
    // The console link is configuration, never a variable: a request's own consoleUrl is dropped.
    const linked = requestOf({
      templateId: "N-02",
      severity: "CRITICAL",
      notificationKey: "k2",
      vars: { ...SAMPLES["N-02"], consoleUrl: "https://evil.example.net" },
    });
    expect(render(linked, CONSOLE).message).toContain("https://console.example.org/events/");
    expect(render(linked, CONSOLE).message).not.toContain("evil");
  });

  it("FR-NOTIF-01 a request that is not valid names what is wrong and none of the values", () => {
    const problem = (payload: unknown): string => {
      try {
        requestOf(payload);
      } catch (e: unknown) {
        return (e as Error).message;
      }
      return "accepted";
    };
    const good = { templateId: "N-05", severity: "MEDIUM", notificationKey: "k", vars: SAMPLES["N-05"] };
    expect(problem(good)).toBe("accepted");
    expect(problem({ ...good, templateId: "N-99" })).toBe("unknown templateId");
    expect(problem({ ...good, severity: "URGENT" })).toBe("unknown severity");
    expect(problem({ ...good, notificationKey: "" })).toBe("notificationKey is missing or too long");
    expect(problem({ ...good, notificationKey: "k".repeat(257) })).toBe("notificationKey is missing or too long");
    expect(problem({ ...good, vars: { connectorKey: "sec-press" } })).toBe("vars.failures is missing or not a scalar");
    expect(problem({ ...good, vars: { connectorKey: { nested: "x" }, failures: 5 } })).toBe(
      "vars.connectorKey is missing or not a scalar",
    );
    expect(problem({ ...good, vars: "x" })).toBe("vars is not an object");
    expect(problem("x")).toBe("payload is not an object");
  });
});
