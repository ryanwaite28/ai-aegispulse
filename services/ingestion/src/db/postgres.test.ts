import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger } from "@aegispulse/ts-platform/logging";
import type { Config } from "../config.js";
import { createPostgresPool } from "./postgres.js";

describe("postgres pool (NFR-11)", () => {
  it("logs and survives a lost idle client (e.g. 57P01 from pg_terminate_backend) instead of crashing the runtime", async () => {
    const lines: string[] = [];
    const logger = createLogger({
      service: "test",
      version: "test",
      env: "local",
      destination: new Writable({ write: (c: Buffer, _e, cb) => (lines.push(c.toString()), cb()) }),
    });
    const pool = createPostgresPool(
      { PG_HOST: "127.0.0.1", PG_PORT: 1, PG_DATABASE: "x", PG_USER: "x", PG_PASSWORD: "x" } as unknown as Config,
      logger,
    );
    const lost = Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
    // Without a listener an EventEmitter 'error' throws, which in a pool is an uncaught exception that exits the process.
    expect(() => pool.emit("error", lost)).not.toThrow();
    expect(lines.join("")).toContain("idle postgres client lost");
    await pool.end();
  });
});
