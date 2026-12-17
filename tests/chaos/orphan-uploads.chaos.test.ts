// Chaos: orphan upload flood (PROJECT.md §11 Phase 18; FR-FILE-03, FR-FILE-10). One tenant starts more uploads than its
// quota of 60 a minute allows and completes none; half of them leave an object behind. The quota holds the flood back,
// the other tenant is not affected, and the orphan sweep expires exactly the old ones and deletes their objects.
// Uploads are orphans after 1 h, so the scenario moves their created_at back in the local database.
import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { call } from "../e2e/support/world.js";
import { inContainer, job, localOnly, pool, sleep, world } from "./support.js";

const COUNT = Number(process.env["CHAOS_BATCH"] ?? 120);

interface Started {
  readonly fileId: string;
  readonly stored: boolean;
}

/** One upload that is never completed; a throttled init is tried again, like a client that honors the 429. */
async function start(token: string, put: boolean, throttled: () => void): Promise<Started> {
  const body = Buffer.from(`%PDF-1.7 orphan ${randomUUID()}`);
  for (let attempt = 0; attempt < 60; attempt++) {
    const init = await call("POST", "/v1/files/uploads/init", {
      token,
      body: {
        filename: "orphan.pdf",
        contentType: "application/pdf",
        sizeBytes: body.length,
        sha256: createHash("sha256").update(body).digest("hex"),
        purpose: "FILING",
      },
    });
    if (init.status === 429) {
      expect(init.body.error?.code).toBe("UPLOAD_RATE_LIMITED");
      throttled();
      await sleep(5_000);
      continue;
    }
    expect(init.status, JSON.stringify(init.body.error)).toBe(201);
    const d = init.body.data as unknown as {
      fileId: string;
      upload: { url: string; headers: Record<string, string> };
    };
    if (put) {
      const res = await fetch(d.upload.url, { method: "PUT", headers: d.upload.headers, body });
      expect(res.status).toBe(200);
    }
    return { fileId: d.fileId, stored: put };
  }
  throw new Error("an init was throttled for 5 minutes");
}

const sql = (statement: string): Promise<string> =>
  inContainer("postgres", "psql", "-U", "aegis_admin", "-d", "aegispulse", "-v", "ON_ERROR_STOP=1", "-tAc", statement);

interface Stored {
  /** Files whose object a client can still read. */
  readonly current: Set<string>;
  /** Files with at least one stored version behind it: `raw` is versioned (§7), so a delete alone keeps the bytes. */
  readonly versions: Set<string>;
}

/** Asks the object store with the files service's own client and credentials, inside its container. */
const LOOKUP = `
  import { HeadObjectCommand, ListObjectVersionsCommand, S3Client } from "@aws-sdk/client-s3";
  const e = process.env;
  const s3 = new S3Client({ endpoint: e.S3_ENDPOINT, region: e.S3_REGION, forcePathStyle: true,
    credentials: { accessKeyId: e.S3_ACCESS_KEY_ID, secretAccessKey: e.S3_SECRET_ACCESS_KEY } });
  const out = [];
  for (const [id, Bucket, Key] of JSON.parse(process.argv[1])) {
    const current = await s3.send(new HeadObjectCommand({ Bucket, Key })).then(() => true, (x) => {
      if (x.$metadata?.httpStatusCode === 404) return false;
      throw x;
    });
    const v = await s3.send(new ListObjectVersionsCommand({ Bucket, Prefix: Key }));
    out.push({ id, current, versions: (v.Versions ?? []).length });
  }
  console.log(JSON.stringify(out));`;

async function objects(tenantId: string): Promise<Stored> {
  const rows = (await sql(`SELECT id, storage_bucket, storage_key FROM files.files WHERE tenant_id = '${tenantId}'`))
    .trim()
    .split("\n")
    .map((r) => r.split("|"));
  const answer = await inContainer("files", "node", "--input-type=module", "-e", LOOKUP, JSON.stringify(rows));
  const found = JSON.parse(answer) as { id: string; current: boolean; versions: number }[];
  return {
    current: new Set(found.filter((f) => f.current).map((f) => f.id)),
    versions: new Set(found.filter((f) => f.versions > 0).map((f) => f.id)),
  };
}

async function statuses(token: string, files: readonly Started[]): Promise<string[]> {
  return pool(
    files.map((f) => async () => {
      const r = await call("GET", `/v1/files/${f.fileId}`, { token });
      expect(r.status).toBe(200);
      return String(r.body.data?.["status"]);
    }),
    8,
  );
}

describe("chaos: orphan upload flood (FR-FILE-03, FR-FILE-10)", () => {
  it(`FR-FILE-10 ${String(COUNT)} uploads never completed: throttled, then swept without a leaked object`, async ({
    annotate,
  }) => {
    localOnly();
    const w = await world();
    const token = w.a.users.ANALYST.token;
    let throttled = 0;
    const flood = pool(
      Array.from({ length: COUNT }, (_, i) => () => start(token, i % 2 === 0, () => throttled++)),
      20,
    );
    await sleep(2_000); // the flood is under way
    let otherThrottled = 0;
    const other = await start(w.b.users.ANALYST.token, true, () => otherThrottled++);
    const orphans = await flood;
    expect(throttled, "inits refused by the quota").toBeGreaterThan(0);
    expect(otherThrottled, "the other tenant keeps its own quota").toBe(0);

    const stored = new Set(orphans.filter((f) => f.stored).map((f) => f.fileId));
    expect((await objects(w.a.id)).current, "objects before the sweep").toEqual(stored);

    const old = orphans.slice(0, Math.floor(COUNT * 0.9)); // the rest stay young and must survive
    const young = orphans.slice(old.length);
    const ids = old.map((f) => `'${f.fileId}'`).join(",");
    await sql(`UPDATE files.files SET created_at = created_at - interval '2 hours' WHERE id IN (${ids})`);
    await job("files-orphan-sweep");

    expect(new Set(await statuses(token, old))).toEqual(new Set(["EXPIRED"]));
    expect(new Set(await statuses(token, young))).toEqual(new Set(["INITIATED"]));
    const kept = new Set(young.filter((f) => f.stored).map((f) => f.fileId));
    const after = await objects(w.a.id);
    expect(after.current, "objects after the sweep: only the young uploads'").toEqual(kept);
    expect(after.versions, "no swept object keeps a stored version").toEqual(kept);
    expect((await objects(w.b.id)).current).toEqual(new Set([other.fileId]));
    await annotate(
      `${String(COUNT)} uploads started (${String(throttled)} refusals by the quota), ${String(stored.size)} objects stored; ${String(old.length)} expired, ${String(stored.size - kept.size)} objects deleted with every stored version, ${String(young.length)} young uploads kept`,
    );
  }, 900_000);
});
