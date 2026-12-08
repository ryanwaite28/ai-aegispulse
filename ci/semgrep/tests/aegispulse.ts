// Fixtures for ci/semgrep/aegispulse.yaml (`semgrep --test`): `ruleid:` lines must be reported, `ok:` lines must not.
import { timingSafeEqual } from "node:crypto";

declare const db: { query(sql: string | { text: string }, params?: unknown[]): Promise<unknown> };
declare const req: { headers: Record<string, string | undefined>; file: { filename: string; originalName: string } };
declare const s3: { send(input: unknown): Promise<unknown> };

export function compare(expectedSignature: string, signature: string | undefined, account: { tokenHash: string }): boolean {
  // ok: aegispulse.secret-compare-not-constant-time
  if (signature === undefined) return false;
  // ok: aegispulse.secret-compare-not-constant-time
  if (signature === "") return false;
  // ruleid: aegispulse.secret-compare-not-constant-time
  if (signature === expectedSignature) return true;
  // ruleid: aegispulse.secret-compare-not-constant-time
  if (account.tokenHash !== req.headers["x-token"]) return false;
  // ok: aegispulse.secret-compare-not-constant-time
  if (signature.length !== expectedSignature.length) return false;
  // ok: aegispulse.secret-compare-not-constant-time
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature));
}

const TABLE = "files.files";
export async function sql(tenantId: string, name: string): Promise<void> {
  // ok: aegispulse.sql-built-from-strings
  await db.query("SELECT id FROM files.files WHERE tenant_id = $1", [tenantId]);
  // ok: aegispulse.sql-built-from-strings
  await db.query(`SELECT id
                    FROM files.files WHERE tenant_id = $1`, [tenantId]);
  // ok: aegispulse.sql-built-from-strings
  await db.query("SELECT id " + "FROM files.files", []);
  // ruleid: aegispulse.sql-built-from-strings
  await db.query(`SELECT id FROM files.files WHERE name = '${name}'`);
  // ruleid: aegispulse.sql-built-from-strings
  await db.query("SELECT id FROM files.files WHERE name = '" + name + "'", []);
  // ok: aegispulse.sql-built-from-strings
  await db.query({ text: `SELECT id FROM ${TABLE} WHERE tenant_id = $1` }, [tenantId]);
  // ruleid: aegispulse.sql-built-from-strings
  await db.query({ text: `SELECT id FROM ${TABLE} WHERE tenant_id = '${tenantId}'` });
}

export class Repo {
  private readonly table = "files.files";
  private readonly outboxTable = "files.outbox_events";
  async purge(days: number, status: string): Promise<void> {
    // ok: aegispulse.sql-built-from-strings
    await db.query(`DELETE FROM ${this.table} WHERE created_at < now() - make_interval(days => $1)`, [days]);
    // ok: aegispulse.sql-built-from-strings
    await db.query(`DELETE FROM ${this.outboxTable} WHERE status = $1`, [status]);
    // ruleid: aegispulse.sql-built-from-strings
    await db.query(`DELETE FROM ${this.table} WHERE status = '${status}'`);
  }
}

export async function keys(tenantId: string, fileId: string): Promise<void> {
  // ok: aegispulse.object-key-from-filename
  const storageKey = `tenants/${tenantId}/files/${fileId}`;
  // ruleid: aegispulse.object-key-from-filename
  const objectKey = `tenants/${tenantId}/${req.file.filename}`;
  // ruleid: aegispulse.object-key-from-filename
  const badStorageKey = "uploads/" + req.file.originalName;
  // ruleid: aegispulse.object-key-from-filename
  await s3.send({ Bucket: "b", Key: `uploads/${req.file.filename}` });
  // ok: aegispulse.object-key-from-filename
  await s3.send({ Bucket: "b", Key: storageKey, Metadata: { name: req.file.originalName } });
  // ok: aegispulse.object-key-from-filename
  const label = `file ${req.file.filename}`;
  void objectKey; void badStorageKey; void label;
}
