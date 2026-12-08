// SSRF suite through the deployed stack (FR-WHK-06, FR-FILE-11, §14): a signed webhook names attachments on hosts the
// tenant admin has allowlisted, and the platform must still not reach inward. The guard's own rules (DNS rebinding,
// redirects, every address range) are proven in services/files; here the whole path is: gateway → ingestion →
// ingestion.attachments.q → files.registerRemoteFile → the delivery's attachment notes.
import { createHmac, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BASE_URL, call, world } from "../e2e/support/world.js";

interface Attachment {
  url: string;
  filename: string;
  contentType: string;
}
type Note = Record<string, unknown>;

function sign(secret: string, ts: string, deliveryId: string, raw: Buffer): string {
  return `v1=${createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(`${ts}.${deliveryId}.`), raw]))
    .digest("hex")}`;
}

/** Registers a source with the allowlist, sends one signed delivery with the attachments, and waits for its notes. */
async function deliver(
  allowedAttachmentHosts: string[],
  attachments: Attachment[],
): Promise<{ notes: Note[]; token: string }> {
  const w = await world();
  const token = w.a.users.TENANT_ADMIN.token;
  const key = `e2e-ssrf-${randomUUID().slice(0, 8)}`;
  const created = await call("POST", "/v1/webhook-sources", {
    token,
    body: { sourceKey: key, displayName: "E2E attachments", allowedAttachmentHosts },
  });
  expect(created.status).toBe(201);
  const sourceId = String(created.body.data?.["id"]);
  const raw = Buffer.from(
    JSON.stringify({
      externalId: `e2e-${randomUUID()}`,
      category: "COMPLIANCE_DISCLOSURE",
      title: "E2E disclosure with attachments",
      publishedAt: new Date().toISOString(),
      attachments,
    }),
  );
  const ts = String(Math.floor(Date.now() / 1000));
  const deliveryId = `d-${randomUUID()}`;
  const sent = await fetch(`${BASE_URL}/webhooks/${key}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-aegis-signature": sign(String(created.body.data?.["signingSecret"]), ts, deliveryId, raw),
      "x-aegis-timestamp": ts,
      "x-aegis-delivery-id": deliveryId,
    },
    body: raw,
  });
  expect(sent.status).toBe(202); // the sender never waits for a fetch (NFR-01)

  let notes: Note[] = [];
  for (let i = 0; i < 120 && notes.length < attachments.length; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const list = await call("GET", `/v1/webhook-sources/${sourceId}/deliveries`, { token });
    notes = ((list.body.data ?? [])[0]?.["attachmentNotes"] ?? []) as Note[];
  }
  return { notes, token };
}

const pdf = (url: string, filename: string): Attachment => ({ url, filename, contentType: "application/pdf" });

// A deployed environment serves its console next to the API host ("…-api.<zone>" → "….<zone>"): a public page of our
// own to fetch. The local stack has no public host, so the fetch itself is proven there by the Files suites only.
const api = new URL(BASE_URL);
const publicFixture =
  api.protocol === "https:" && api.hostname.includes("-api.") ? api.hostname.replace("-api.", ".") : undefined;

describe("SSRF through webhook attachments (FR-WHK-06, FR-FILE-11)", () => {
  it("FR-FILE-11 localhost, a decimal IP and the metadata address are never fetched, even when the tenant allowlists them; FR-WHK-06 another host is attachment_rejected", async () => {
    const { notes } = await deliver(
      ["localhost", "127.0.0.1", "169.254.169.254"],
      [
        pdf("https://localhost/internal/admin.pdf", "a.pdf"),
        pdf("https://2130706433/internal/admin.pdf", "b.pdf"), // decimal spelling of 127.0.0.1
        pdf("https://169.254.169.254/latest/meta-data/iam.pdf", "c.pdf"),
        pdf("https://127.0.0.1:443/x.pdf?token=t0p-s3cret", "d.pdf"),
        pdf("https://not-on-the-list.example.net/report.pdf", "e.pdf"),
      ],
    );
    expect(notes.map((n) => [n["index"], n["status"], n["reason"]])).toEqual([
      [0, "failed", "ADDRESS_NOT_PUBLIC"],
      [1, "failed", "HOST_IS_AN_ADDRESS"],
      [2, "failed", "HOST_IS_AN_ADDRESS"],
      [3, "failed", "HOST_IS_AN_ADDRESS"],
      [4, "attachment_rejected", "HOST_NOT_ALLOWED"],
    ]);
    expect(notes.every((n) => n["fileId"] === undefined)).toBe(true); // nothing was stored
    expect(JSON.stringify(notes)).not.toContain("t0p-s3cret"); // a note holds the host and the file name, never the URL
  });

  it.runIf(publicFixture !== undefined)(
    "FR-WHK-06 an attachment on an allowlisted public host becomes a file that is validated and processed",
    async () => {
      const host = String(publicFixture);
      const { notes, token } = await deliver(
        [host],
        [{ url: `https://${host}/`, filename: "index.html", contentType: "text/html" }],
      );
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({ index: 0, host, filename: "index.html", status: "registered" });

      const fileId = String(notes[0]?.["fileId"]);
      let file: Record<string, unknown> = {};
      for (let i = 0; i < 180 && file["status"] !== "PROCESSED"; i++) {
        await new Promise((r) => setTimeout(r, 500));
        file = (await call("GET", `/v1/files/${fileId}`, { token })).body.data ?? {};
        expect(["UPLOADED", "VALIDATED", "PROCESSING", "PROCESSED"]).toContain(file["status"]); // never FAILED
      }
      expect(file["status"]).toBe("PROCESSED");
    },
    150_000,
  );
});
