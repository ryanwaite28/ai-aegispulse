// FR-FILE-01..04 through the gateway against the compose stack: init → presigned PUT straight to the object store
// (PUBLIC_OBJECTS_URL) → complete → UPLOADED; dedup; complete without a PUT; abort; tenant isolation.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { call, world } from "./support/world.js";

function pdf(): { body: Buffer; input: Record<string, unknown> } {
  const body = Buffer.from(`%PDF-1.7 e2e ${randomUUID()}`);
  return {
    body,
    input: {
      filename: "e2e-report.pdf",
      contentType: "application/pdf",
      sizeBytes: body.length,
      sha256: createHash("sha256").update(body).digest("hex"),
      purpose: "FILING",
    },
  };
}

interface Upload {
  method: string;
  url: string;
  headers: Record<string, string>;
}

describe("file uploads over the gateway (FR-FILE-01..04)", () => {
  it("ANALYST: init (201) → PUT to the presigned URL → complete → UPLOADED; same content again → 200 deduplicated", async () => {
    const w = await world();
    const token = w.a.users.ANALYST.token;
    const { body, input } = pdf();
    const init = await call("POST", "/v1/files/uploads/init", { token, body: input });
    expect(init.status).toBe(201);
    const data = init.body.data as unknown as { fileId: string; status: string; upload: Upload };
    expect(data.status).toBe("INITIATED");
    expect(data.upload.url).not.toContain("e2e-report");
    const put = await fetch(data.upload.url, { method: "PUT", headers: data.upload.headers, body });
    expect(put.status).toBe(200);
    const done = await call("POST", `/v1/files/uploads/${data.fileId}/complete`, { token });
    expect(done.status).toBe(200);
    expect(done.body.data).toMatchObject({ id: data.fileId, status: "UPLOADED", sha256: input["sha256"] });
    expect(JSON.stringify(done.body.data)).not.toContain("storageKey");

    const again = await call("POST", "/v1/files/uploads/init", { token, body: { ...input, filename: "copy.pdf" } });
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ fileId: data.fileId, deduplicated: true });
    expect(again.body.data?.["upload"]).toBeUndefined();
  });

  it("complete without a PUT → 409 UPLOAD_NOT_FOUND_IN_STORAGE; abort → EXPIRED; tenant B sees 404", async () => {
    const w = await world();
    const integ = w.a.integration.token;
    const init = await call("POST", "/v1/files/uploads/init", { token: integ, body: pdf().input });
    expect(init.status).toBe(201);
    const fileId = String(init.body.data?.["fileId"]);
    const early = await call("POST", `/v1/files/uploads/${fileId}/complete`, { token: integ });
    expect({ status: early.status, code: early.body.error?.code }).toEqual({
      status: 409,
      code: "UPLOAD_NOT_FOUND_IN_STORAGE",
    });
    const other = await call("POST", `/v1/files/uploads/${fileId}/abort`, { token: w.b.users.ANALYST.token });
    expect(other.status).toBe(404);
    const aborted = await call("POST", `/v1/files/uploads/${fileId}/abort`, { token: integ });
    expect(aborted.body.data).toMatchObject({ status: "EXPIRED" });
  });

  it("type allowlist (422), the filename pattern (422), contract size bound (422) and PLATFORM_ADMIN via X-Aegis-Tenant", async () => {
    const w = await world();
    const token = w.a.users.ANALYST.token;
    const base = pdf().input;
    const bad = await call("POST", "/v1/files/uploads/init", {
      token,
      body: { ...base, contentType: "application/zip" },
    });
    expect(bad.body.error?.code).toBe("FILE_TYPE_NOT_ALLOWED");
    const traversal = await call("POST", "/v1/files/uploads/init", {
      token,
      body: { ...base, filename: "../../etc/passwd" },
    });
    expect({ status: traversal.status, code: traversal.body.error?.code }).toEqual({
      status: 422,
      code: "VALIDATION_ERROR",
    });
    const big = await call("POST", "/v1/files/uploads/init", {
      token,
      body: { ...base, sizeBytes: 512 * 1024 * 1024 + 1 },
    });
    // Above the contract maximum (512 MiB) the request itself is invalid (422); FILE_TOO_LARGE (413) is for sizes
    // the schema allows but the configuration does not (> 64 MiB with multipart off; integration-tested).
    expect({ status: big.status, code: big.body.error?.code }).toEqual({ status: 422, code: "VALIDATION_ERROR" });
    const pa = await call("POST", "/v1/files/uploads/init", {
      token: w.pa,
      headers: { "x-aegis-tenant": w.a.id },
      body: pdf().input,
    });
    expect(pa.status).toBe(201);
    const paNoTenant = await call("POST", "/v1/files/uploads/init", { token: w.pa, body: pdf().input });
    expect(paNoTenant.status).toBe(403);
  });

  it("validation over the stack (FR-FILE-05/07/08): clean PDF → VALIDATED + downloadable; EICAR (real clamd) and PDF-as-CSV → QUARANTINED", async () => {
    const w = await world();
    const token = w.a.users.ANALYST.token;
    const eicar = Buffer.from("X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*");
    const cases: [Buffer, string, string][] = [
      [Buffer.from(`%PDF-1.7 clean ${randomUUID()}`), "application/pdf", "VALIDATED"],
      [eicar, "text/plain", "QUARANTINED"],
      [Buffer.from(`%PDF-1.4 declared as csv ${randomUUID()}`), "text/csv", "QUARANTINED"],
    ];
    const ids: string[] = [];
    for (const [body, contentType] of cases) {
      const input = {
        filename: "probe.txt",
        contentType,
        sizeBytes: body.length,
        sha256: createHash("sha256").update(body).digest("hex"),
        purpose: "OTHER",
        allowDuplicate: true,
      };
      const init = await call("POST", "/v1/files/uploads/init", { token, body: input });
      expect(init.status).toBe(201);
      const data = init.body.data as unknown as { fileId: string; upload: Upload };
      expect((await fetch(data.upload.url, { method: "PUT", headers: data.upload.headers, body })).status).toBe(200);
      expect((await call("POST", `/v1/files/uploads/${data.fileId}/complete`, { token })).body.data).toMatchObject({
        status: "UPLOADED",
      });
      ids.push(data.fileId);
    }
    const settled = async (id: string): Promise<Record<string, unknown>> => {
      for (let i = 0; i < 60; i++) {
        const r = await call("GET", `/v1/files/${id}`, { token });
        if (r.body.data?.["status"] !== "UPLOADED") return r.body.data ?? {};
        await new Promise((res) => setTimeout(res, 500));
      }
      throw new Error(`file ${id} still UPLOADED after 30 s`);
    };
    const [clean, malware, mismatch] = await Promise.all(ids.map(settled));
    // Validation passed. From there doc-extraction may already have picked the file up (FR-DOC-01), so any of the
    // three states after validation is right; QUARANTINED or FAILED is not.
    expect(clean).toMatchObject({ detectedType: "application/pdf" });
    expect(["VALIDATED", "PROCESSING", "PROCESSED"]).toContain(clean?.["status"]);
    expect(malware).toMatchObject({
      status: "QUARANTINED",
      failureReason: expect.stringMatching(/^MALWARE:/) as unknown,
    });
    expect(mismatch).toMatchObject({ status: "QUARANTINED", failureReason: "TYPE_MISMATCH:application/pdf" });

    // FR-FILE-08: a VALIDATED file downloads as an attachment; a quarantined one needs TENANT_ADMIN + acknowledgement.
    const dl = await call("GET", `/v1/files/${String(ids[0])}/download-url`, { token });
    const got = await fetch(String(dl.body.data?.["url"]));
    expect(got.status).toBe(200);
    expect(got.headers.get("content-disposition")).toContain("attachment");
    const denied = await call("GET", `/v1/files/${String(ids[1])}/download-url?acknowledgeQuarantine=true`, { token });
    expect({ status: denied.status, code: denied.body.error?.code }).toEqual({ status: 403, code: "FILE_QUARANTINED" });
    const ta = w.a.users.TENANT_ADMIN.token;
    expect((await call("GET", `/v1/files/${String(ids[1])}/download-url`, { token: ta })).status).toBe(403);
    const acked = await call("GET", `/v1/files/${String(ids[1])}/download-url?acknowledgeQuarantine=true`, {
      token: ta,
    });
    expect(acked.status).toBe(200);
    expect((await fetch(String(acked.body.data?.["url"]))).status).toBe(200);

    // FR-FILE-09: list by status; tenant B sees none of A's files.
    const listed = await call("GET", "/v1/files?status=QUARANTINED&limit=100", { token });
    expect((listed.body.data as unknown as { id: string }[]).map((f) => f.id)).toEqual(
      expect.arrayContaining([ids[1], ids[2]]),
    );
    const other = await call("GET", `/v1/files/${String(ids[0])}`, { token: w.b.users.ANALYST.token });
    expect(other.status).toBe(404);
  });

  it("FR-FILE-12 TENANT_ADMIN soft-deletes a file (then 404); ANALYST may not delete", async () => {
    const w = await world();
    const init = await call("POST", "/v1/files/uploads/init", { token: w.a.users.ANALYST.token, body: pdf().input });
    const fileId = String(init.body.data?.["fileId"]);
    expect((await call("DELETE", `/v1/files/${fileId}`, { token: w.a.users.ANALYST.token })).status).toBe(403);
    const del = await call("DELETE", `/v1/files/${fileId}`, { token: w.a.users.TENANT_ADMIN.token });
    expect(del.status).toBe(200);
    expect((await call("GET", `/v1/files/${fileId}`, { token: w.a.users.ANALYST.token })).status).toBe(404);
    expect((await call("DELETE", `/v1/files/${fileId}`, { token: w.a.users.TENANT_ADMIN.token })).status).toBe(404);
  });

  it(
    "FR-FILE-13 a 200 MiB file uploads as 16 MiB parts (every request < 100 MB) → UPLOADED → VALIDATED",
    { timeout: 300_000 },
    async () => {
      const w = await world();
      const token = w.a.users.ANALYST.token;
      const size = 200 * 1024 * 1024;
      const body = Buffer.alloc(size, `synthetic ledger line ${randomUUID()}\n`);
      const init = await call("POST", "/v1/files/uploads/init", {
        token,
        body: {
          filename: "ledger-200mib.txt",
          contentType: "text/plain",
          sizeBytes: size,
          sha256: createHash("sha256").update(body).digest("hex"),
          purpose: "OTHER",
        },
      });
      expect(init.status).toBe(201);
      const data = init.body.data as unknown as {
        fileId: string;
        multipart: { uploadId: string; partSizeBytes: number; parts: { partNumber: number; url: string }[] };
      };
      expect(data.multipart.parts).toHaveLength(13);
      const parts: { partNumber: number; etag: string }[] = [];
      for (const part of data.multipart.parts) {
        const start = (part.partNumber - 1) * data.multipart.partSizeBytes;
        const chunk = body.subarray(start, Math.min(size, start + data.multipart.partSizeBytes));
        expect(chunk.length).toBeLessThan(100_000_000); // Cloudflare's edge cap
        const res = await fetch(part.url, { method: "PUT", body: chunk });
        expect(res.status).toBe(200);
        parts.push({ partNumber: part.partNumber, etag: res.headers.get("etag") ?? "" });
      }
      const done = await call("POST", `/v1/files/uploads/${data.fileId}/complete`, { token, body: { parts } });
      expect(done.status).toBe(200);
      expect(done.body.data).toMatchObject({ status: "UPLOADED", sizeBytes: size });
      let status = "UPLOADED";
      for (let i = 0; i < 240 && status === "UPLOADED"; i++) {
        await new Promise((r) => setTimeout(r, 500));
        const poll = await call("GET", `/v1/files/${data.fileId}`, { token });
        // The read API must stay available while the service validates a large file; a failure names its answer.
        expect({ status: poll.status, error: poll.body.error?.code }).toEqual({ status: 200, error: undefined });
        status = String(poll.body.data?.["status"]);
      }
      // full SHA-256 + clamd scan of 200 MiB passed. A text file then moves on to extraction (FR-DOC-01), so the
      // poll may already see a later state; every one of them means validation succeeded.
      expect(["VALIDATED", "PROCESSING", "PROCESSED"]).toContain(status);
    },
  );

  it("FR-DOC-01 / FR-DOC-04 / FR-DOC-05 a text file is extracted: VALIDATED → PROCESSED with one artifact record and one review case", async () => {
    const w = await world();
    const token = w.a.users.ANALYST.token;
    const body = Buffer.from(`Quarterly  filing ${randomUUID()}\r\nAcme Corp announces results.\n`);
    const init = await call("POST", "/v1/files/uploads/init", {
      token,
      body: {
        filename: "filing.txt",
        contentType: "text/plain",
        sizeBytes: body.length,
        sha256: createHash("sha256").update(body).digest("hex"),
        purpose: "FILING",
        allowDuplicate: true,
      },
    });
    expect(init.status).toBe(201);
    const data = init.body.data as unknown as { fileId: string; upload: Upload };
    expect((await fetch(data.upload.url, { method: "PUT", headers: data.upload.headers, body })).status).toBe(200);
    expect((await call("POST", `/v1/files/uploads/${data.fileId}/complete`, { token })).status).toBe(200);
    let file: Record<string, unknown> = {};
    for (let i = 0; i < 120 && file["status"] !== "PROCESSED"; i++) {
      await new Promise((r) => setTimeout(r, 500));
      file = (await call("GET", `/v1/files/${data.fileId}`, { token })).body.data ?? {};
      expect(["UPLOADED", "VALIDATED", "PROCESSING", "PROCESSED"]).toContain(file["status"]); // never FAILED
    }
    expect(file["status"]).toBe("PROCESSED");
    const artifacts = file["artifacts"] as Record<string, unknown>[];
    expect(artifacts).toHaveLength(1);
    // The text names nobody this tenant tracks and no event type, so the result asks for review instead of claiming
    // completion (FR-DOC-04). The artifact keys are internal pointers and are not part of the public view.
    expect(artifacts[0]).toMatchObject({
      extractorVersion: expect.stringMatching(/^extract-\d+\.\d+\.\d+$/) as unknown,
      resultStatus: "REVIEW_REQUIRED",
      confidence: 0.2,
      summary: { eventTypeGuess: "OTHER", redFlags: [] },
    });

    // FR-DOC-04 / FR-CASE-01: the review request opens one EXTRACTION_REVIEW case that points at the file.
    let reviews: Record<string, unknown>[] = [];
    for (let i = 0; i < 60 && reviews.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const listed = await call("GET", "/v1/cases?caseType=EXTRACTION_REVIEW&limit=100", { token });
      expect(listed.status).toBe(200);
      reviews = (listed.body.data as unknown as Record<string, unknown>[]).filter(
        (c) => c["triggerFileId"] === data.fileId,
      );
    }
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ caseType: "EXTRACTION_REVIEW", triggerFileId: data.fileId });
  }, 120_000);

  it("FR-DOC-02 / FR-DOC-03 a text PDF, a scanned PDF (OCR), an HTML page and a damaged PDF all reach PROCESSED with their event type", async () => {
    const w = await world();
    const token = w.a.users.ANALYST.token;
    const golden = (name: string): Buffer =>
      readFileSync(
        fileURLToPath(new URL(`../../services/doc-extraction/tests/fixtures/golden/${name}`, import.meta.url)),
      );
    // FR-DOC-04: confidence = 0.4 x entities + 0.4 x event type + 0.2 x parse quality. This tenant tracks none of the
    // named companies (entities 0), every page produced text (0.2), and the event-type rules decide each document
    // (0.4 x 0.9): 0.56, below the 0.70 that completes. The scanned PDF has no text layer, so its event type and its
    // 0.56 exist only because OCR read it.
    const documents: [string, string, Buffer, number, string][] = [
      ["filing-text.pdf", "application/pdf", golden("filing-text.pdf"), 0.56, "ACQUISITION_ANNOUNCED"],
      ["filing-scanned.pdf", "application/pdf", golden("filing-scanned.pdf"), 0.56, "COMPLIANCE_DISCLOSURE"],
      ["notice.html", "text/html", golden("notice.html"), 0.56, "REGULATION_PUBLISHED"],
      ["damaged.pdf", "application/pdf", Buffer.from(`%PDF-1.7 not a document ${randomUUID()}`), 0, "OTHER"],
    ];
    const ids: string[] = [];
    for (const [filename, contentType, body] of documents) {
      const init = await call("POST", "/v1/files/uploads/init", {
        token,
        body: {
          filename,
          contentType,
          sizeBytes: body.length,
          sha256: createHash("sha256").update(body).digest("hex"),
          purpose: "FILING",
          allowDuplicate: true,
        },
      });
      expect(init.status).toBe(201);
      const data = init.body.data as unknown as { fileId: string; upload: Upload };
      expect((await fetch(data.upload.url, { method: "PUT", headers: data.upload.headers, body })).status).toBe(200);
      expect((await call("POST", `/v1/files/uploads/${data.fileId}/complete`, { token })).status).toBe(200);
      ids.push(data.fileId);
    }
    const processed = async (id: string): Promise<Record<string, unknown>> => {
      let file: Record<string, unknown> = {};
      for (let i = 0; i < 180 && file["status"] !== "PROCESSED"; i++) {
        await new Promise((r) => setTimeout(r, 500));
        file = (await call("GET", `/v1/files/${id}`, { token })).body.data ?? {};
        expect(["UPLOADED", "VALIDATED", "PROCESSING", "PROCESSED"]).toContain(file["status"]); // never FAILED
      }
      return file;
    };
    const files = await Promise.all(ids.map(processed));
    for (const [i, file] of files.entries()) {
      const [filename, , , confidence, eventTypeGuess] = documents[i] as [string, string, Buffer, number, string];
      expect(file["status"], filename).toBe("PROCESSED");
      const artifacts = file["artifacts"] as Record<string, unknown>[];
      expect(artifacts, filename).toHaveLength(1);
      // A document the parser cannot read is not failed: it is recorded for review with confidence 0.
      expect(artifacts[0], filename).toMatchObject({
        resultStatus: "REVIEW_REQUIRED",
        confidence,
        summary: { eventTypeGuess },
      });
    }
  }, 150_000);

  it("FR-DOC-03 / FR-DOC-04 a filing that names an entity the tenant tracks is extracted and completes", async () => {
    const w = await world();
    const token = w.a.users.ANALYST.token;
    // The tenant tracks this company by name and ticker (FR-ENT-03 resolves the ticker exactly).
    const ticker = `Z${randomUUID()
      .replace(/[^a-f]/g, "")
      .slice(0, 4)
      .toUpperCase()
      .padEnd(4, "Q")}`;
    const entity = await call("POST", "/v1/entities", {
      token,
      body: { name: `Zephyrion ${ticker} Holdings Inc.`, entityType: "ORGANIZATION", ticker },
    });
    expect(entity.status).toBe(201);
    const body = Buffer.from(
      `Zephyrion ${ticker} Holdings Inc. (${ticker}) has entered into a definitive agreement to acquire ` +
        `Borealis Analytics Ltd. The transaction is expected to close in March. Reference ${randomUUID()}.\n`,
    );
    const init = await call("POST", "/v1/files/uploads/init", {
      token,
      body: {
        filename: "acquisition.txt",
        contentType: "text/plain",
        sizeBytes: body.length,
        sha256: createHash("sha256").update(body).digest("hex"),
        purpose: "FILING",
        allowDuplicate: true,
      },
    });
    expect(init.status).toBe(201);
    const data = init.body.data as unknown as { fileId: string; upload: Upload };
    expect((await fetch(data.upload.url, { method: "PUT", headers: data.upload.headers, body })).status).toBe(200);
    expect((await call("POST", `/v1/files/uploads/${data.fileId}/complete`, { token })).status).toBe(200);
    let file: Record<string, unknown> = {};
    for (let i = 0; i < 120 && file["status"] !== "PROCESSED"; i++) {
      await new Promise((r) => setTimeout(r, 500));
      file = (await call("GET", `/v1/files/${data.fileId}`, { token })).body.data ?? {};
      expect(["UPLOADED", "VALIDATED", "PROCESSING", "PROCESSED"]).toContain(file["status"]);
    }
    expect(file["status"]).toBe("PROCESSED");
    const artifacts = file["artifacts"] as Record<string, unknown>[];
    expect(artifacts).toHaveLength(1);
    // Entities 1.0 (exact ticker), event type 0.9 (rules), parse quality 1.0: 0.4 + 0.36 + 0.2.
    expect(artifacts[0]).toMatchObject({
      resultStatus: "COMPLETED",
      confidence: 0.96,
      summary: { eventTypeGuess: "ACQUISITION_ANNOUNCED", redFlags: [] },
    });
    expect((artifacts[0]?.["summary"] as { entityCount: number }).entityCount).toBeGreaterThanOrEqual(1);
    // A completed extraction asks for no review.
    await new Promise((r) => setTimeout(r, 3000));
    const reviews = await call("GET", "/v1/cases?caseType=EXTRACTION_REVIEW&limit=100", { token });
    expect(
      (reviews.body.data as unknown as Record<string, unknown>[]).filter((c) => c["triggerFileId"] === data.fileId),
    ).toEqual([]);
  }, 120_000);

  it("FR-TXN-02 a CSV batch with a bad row is PROCESSED with counts, a JSON batch too, and a wrong header fails the file", async () => {
    const w = await world();
    const token = w.a.users.ANALYST.token;
    const upload = async (content: string, contentType: string, filename: string): Promise<Record<string, unknown>> => {
      const bytes = Buffer.from(content);
      const init = await call("POST", "/v1/files/uploads/init", {
        token,
        body: {
          filename,
          contentType,
          sizeBytes: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          purpose: "TRANSACTION_BATCH",
          allowDuplicate: true,
        },
      });
      expect(init.status, JSON.stringify(init.body.error)).toBe(201);
      const data = init.body.data as unknown as { fileId: string; upload: Upload };
      expect((await fetch(data.upload.url, { method: "PUT", headers: data.upload.headers, body: bytes })).status).toBe(
        200,
      );
      expect((await call("POST", `/v1/files/uploads/${data.fileId}/complete`, { token })).status).toBe(200);
      let file: Record<string, unknown> = {};
      for (let i = 0; i < 120 && file["status"] !== "PROCESSED" && file["status"] !== "FAILED"; i++) {
        await new Promise((r) => setTimeout(r, 500));
        file = (await call("GET", `/v1/files/${data.fileId}`, { token })).body.data ?? {};
      }
      return file;
    };
    const account = `acc-${randomUUID().slice(0, 8)}`;
    const at = new Date().toISOString();
    const header = "accountId,counterpartyId,counterpartyName,amount,currency,country,channel,occurredAt,metadata";
    const csv =
      `${header}\r\n` +
      `${account},cp-1,"Batch, Counterparty",120.00,EUR,DE,ACH,${at},\r\n` +
      `${account},cp-2,Batch Counterparty,75.50,XYZ,DE,ACH,${at},\r\n` + // not in the FX table
      `${account},cp-3,Batch Counterparty,10.25,USD,US,CARD,${at},"{""desk"":""e2e""}"\r\n`;
    const processed = await upload(csv, "text/csv", "payments.csv");
    expect(processed["status"]).toBe("PROCESSED");
    expect(processed["artifacts"]).toEqual([
      expect.objectContaining({ resultStatus: "COMPLETED", confidence: 1, rowsAccepted: 2, rowsRejected: 1 }),
    ]);

    const rows = [1, 2].map((n) => ({
      accountId: account,
      counterpartyId: `cp-j${n}`,
      counterpartyName: "Batch Counterparty",
      amount: `${n}5.00`,
      currency: "EUR",
      country: "FR",
      channel: "INTERNAL",
      occurredAt: at,
    }));
    const json = await upload(JSON.stringify(rows), "application/json", "payments.json");
    expect(json["status"]).toBe("PROCESSED");
    expect(json["artifacts"]).toEqual([expect.objectContaining({ rowsAccepted: 2, rowsRejected: 0 })]);

    const failed = await upload(`account,amount\r\n${account},1.00\r\n`, "text/csv", "wrong-header.csv");
    expect(failed).toMatchObject({ status: "FAILED", failureReason: "BATCH_HEADER_INVALID" });
    expect(failed["artifacts"]).toEqual([]);

    // A batch is not a document: it asks for no extraction review.
    await new Promise((r) => setTimeout(r, 3000));
    const reviews = await call("GET", "/v1/cases?caseType=EXTRACTION_REVIEW&limit=100", { token });
    const batchFiles = [processed["id"], json["id"], failed["id"]];
    expect(
      (reviews.body.data as unknown as Record<string, unknown>[]).filter((c) =>
        batchFiles.includes(c["triggerFileId"]),
      ),
    ).toEqual([]);
  }, 240_000);
});
