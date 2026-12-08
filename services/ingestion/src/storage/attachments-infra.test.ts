import { describe, expect, it } from "vitest";
import { TransientError } from "@aegispulse/ts-platform/errors";
import { HttpStatusError, type InternalServiceClient } from "@aegispulse/ts-platform/http-client";
import type { RemoteFileRequest } from "../service/orchestrators/process-delivery-attachments.usecase.js";
import { FilesRemoteFiles, S3RawBodyReader } from "./attachments-infra.js";

const request: RemoteFileRequest = {
  tenantId: "0193f0a0-0000-7000-8000-000000000001",
  url: "https://files.example.org/a.pdf",
  allowedHosts: ["files.example.org"],
  filename: "a.pdf",
  contentType: "application/pdf",
  idempotencyKey: "attachment:d1:0",
};

function files(answer: () => unknown): { port: FilesRemoteFiles; calls: unknown[][] } {
  const calls: unknown[][] = [];
  const client = {
    invoke: (...args: unknown[]) => {
      calls.push(args);
      try {
        return Promise.resolve(answer());
      } catch (error: unknown) {
        return Promise.reject(error instanceof Error ? error : new Error("unexpected"));
      }
    },
  } as unknown as InternalServiceClient<"files">;
  return { port: new FilesRemoteFiles(client), calls };
}

const refusal = (code: string, detail?: string): HttpStatusError =>
  new HttpStatusError("files", 422, code, "refused", detail === undefined ? [] : [{ field: "url", message: detail }]);

describe("FilesRemoteFiles", () => {
  it("FR-WHK-06 asks files.registerRemoteFile as WEBHOOK_ATTACHMENT with the idempotency key and answers the file id", async () => {
    const { port, calls } = files(() => ({ id: "file-1" }));
    expect(await port.register(request)).toEqual({ fileId: "file-1" });
    expect(calls).toEqual([
      [
        "registerRemoteFile",
        {
          tenantId: request.tenantId,
          url: request.url,
          sourceType: "WEBHOOK_ATTACHMENT",
          allowedHosts: ["files.example.org"],
          filename: "a.pdf",
          contentType: "application/pdf",
        },
        { headers: { "idempotency-key": "attachment:d1:0" } },
      ],
    ]);
  });

  it("FR-WHK-06 a refusal a retry cannot change is an answer with a fixed reason; anything else is thrown for the queue", async () => {
    const answers: [Error, string][] = [
      [refusal("VALIDATION_ERROR", "ADDRESS_NOT_PUBLIC"), "ADDRESS_NOT_PUBLIC"],
      [refusal("VALIDATION_ERROR", "filename: no path separators"), "VALIDATION_ERROR"], // free text is not a reason
      [refusal("FILE_TOO_LARGE"), "FILE_TOO_LARGE"],
      [refusal("STORAGE_QUOTA_EXCEEDED"), "STORAGE_QUOTA_EXCEEDED"],
      [refusal("TENANT_SUSPENDED"), "TENANT_SUSPENDED"],
    ];
    for (const [error, reason] of answers) {
      const { port } = files(() => {
        throw error;
      });
      expect(await port.register(request)).toEqual({ refused: reason });
    }
    for (const error of [new TransientError("DEPENDENCY_UNAVAILABLE", "files down"), refusal("FORBIDDEN")]) {
      const { port } = files(() => {
        throw error;
      });
      await expect(port.register(request)).rejects.toBe(error);
    }
  });
});

describe("S3RawBodyReader", () => {
  it("FR-WHK-06 reads under raw/webhooks/ only", async () => {
    const reader = new S3RawBodyReader({ send: () => Promise.reject(new Error("never asked")) } as never, "bucket");
    await expect(reader.read("raw/files/x")).rejects.toThrow("raw/webhooks/ only");
  });
});
