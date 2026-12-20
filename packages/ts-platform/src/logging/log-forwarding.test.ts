// NFR-07: what reaches OpenObserve as an OTLP log is the line stdout gets, after redaction, never the raw arguments.
import { Writable } from "node:stream";
import { SeverityNumber } from "@opentelemetry/api";
import { afterEach, describe, expect, it } from "vitest";
import { logRecord } from "../telemetry/index.js";
import { REDACTED, createLogger, setLogForwarder, type LogLine } from "./index.js";

afterEach(() => setLogForwarder(undefined));

function logger(lines: string[]): ReturnType<typeof createLogger> {
  return createLogger({
    service: "files",
    version: "abc123",
    env: "local",
    destination: new Writable({
      write: (chunk: Buffer, _e, cb) => {
        lines.push(chunk.toString("utf8"));
        cb();
      },
    }),
  });
}

describe("log forwarding (NFR-07)", () => {
  it("forwards each line as written to stdout, redacted, and nothing once forwarding stops", () => {
    const stdout: string[] = [];
    const forwarded: LogLine[] = [];
    setLogForwarder((line) => forwarded.push(line));
    const log = logger(stdout);
    log.warn({ fileId: "f-1", password: "hunter2", nested: { token: "t", size: 3 } }, "file.upload.completed");
    log.debug("below the level");
    setLogForwarder(undefined);
    log.info("after forwarding stopped");

    expect(stdout).toHaveLength(2);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]).toEqual(JSON.parse(stdout[0] ?? "{}"));
    expect(JSON.stringify(forwarded)).not.toContain("hunter2");
    expect(forwarded[0]).toMatchObject({ password: REDACTED, nested: { token: REDACTED, size: 3 } });
  });

  it("maps a line to an OTLP record: msg is the body, level the severity, the rest attributes", () => {
    const record = logRecord({
      ts: "2026-12-17T10:00:00.000Z",
      level: "error",
      msg: "audit.chain.broken",
      service: "files",
      env: "dev",
      count: 2,
      ok: false,
      nested: { a: 1 },
      gone: null,
    });
    expect(record).toEqual({
      body: "audit.chain.broken",
      severityText: "ERROR",
      severityNumber: SeverityNumber.ERROR,
      timestamp: new Date("2026-12-17T10:00:00.000Z"),
      attributes: { service: "files", env: "dev", count: 2, ok: false, nested: '{"a":1}' },
    });
  });

  it("keeps stdout working when the forwarder throws", () => {
    const stdout: string[] = [];
    setLogForwarder(() => {
      throw new Error("exporter down");
    });
    logger(stdout).info("still written");
    expect(stdout).toHaveLength(1);
  });
});
