import { describe, expect, it } from "vitest";
import { MAX_ROW_ERRORS, differentContent, judgeRow, rowKey } from "./transaction-batch.js";

const NOW = new Date("2026-12-08T12:00:00Z");
const CCY = new Set(["USD", "EUR"]);
const FILE = "0193a5e2-7c1b-7a3e-9f00-2b5d8e4c1a10";
const row = {
  accountId: "acc-1",
  counterpartyId: "cp-1",
  counterpartyName: "Globex Clearing",
  amount: "1250.50",
  currency: "USD",
  country: "US",
  channel: "WIRE",
  occurredAt: "2026-12-08T11:00:00Z",
};
const judge = (r: unknown, n = 7): ReturnType<typeof judgeRow> => judgeRow(FILE, n, r, NOW, CCY);

describe("transaction batch rows (FR-TXN-02)", () => {
  it("FR-TXN-02 a row is judged by the FR-TXN-01 rules and keyed {fileId}:{rowNumber}", () => {
    const ok = judge(row);
    expect(ok).toMatchObject({ ok: true, rowNumber: 7, input: { ...row, idempotencyKey: `${FILE}:7` } });
    expect(rowKey(FILE, 7)).toBe(`${FILE}:7`);
    // The same content in another row is another transaction, with another hash.
    const other = judge(row, 8);
    expect(other.ok && ok.ok && other.requestSha256 !== ok.requestSha256).toBe(true);
    expect(judge({ ...row, metadata: { desk: "fx" } }).ok).toBe(true);
  });

  it("FR-TXN-02 a key carried by the row is ignored", () => {
    const v = judge({ ...row, idempotencyKey: "chosen-by-the-file" });
    expect(v).toMatchObject({ ok: true, input: { idempotencyKey: `${FILE}:7` } });
  });

  it("FR-TXN-02 shape and rule violations name the field and the rule, never the value", () => {
    const shape = judge({ ...row, amount: "12.5", channel: "CHEQUE", iban: "DE89370400440532013000" });
    expect(shape.ok).toBe(false);
    if (shape.ok) return;
    expect(shape.errors.map((e) => e.field).sort()).toEqual(["amount", "channel", undefined].sort());
    expect(shape.errors.every((e) => e.rowNumber === 7)).toBe(true);
    expect(JSON.stringify(shape.errors)).not.toMatch(/12\.5|CHEQUE|DE8937/);

    const rules = judge({ ...row, currency: "XYZ", occurredAt: "2026-12-10T12:00:01Z" });
    expect(rules).toMatchObject({
      ok: false,
      errors: [
        { rowNumber: 7, field: "currency" },
        { rowNumber: 7, field: "occurredAt", issue: "more than 24 h in the future" },
      ],
    });
    expect(judge({ ...row, metadata: "not an object" })).toMatchObject({ ok: false, errors: [{ field: "metadata" }] });
    expect(judge({ ...row, counterpartyName: undefined })).toMatchObject({
      ok: false,
      errors: [{ field: "counterpartyName" }],
    });
  });

  it("FR-TXN-02 a row that is not an object is one rejected row, and a row reports at most five errors", () => {
    for (const notARow of [null, 42, "a,b,c", ["acc-1"]]) {
      expect(judge(notARow)).toEqual({
        ok: false,
        rowNumber: 7,
        errors: [{ rowNumber: 7, issue: "the row is not an object" }],
      });
    }
    const empty = judge({});
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.errors).toHaveLength(MAX_ROW_ERRORS);
    expect(differentContent(3)).toEqual({ rowNumber: 3, issue: "already submitted with different content" });
  });
});
