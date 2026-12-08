// Batch rows (FR-TXN-02). Pure: each row of a transaction batch file is judged by the same shape and rules as a single
// submission (FR-TXN-01). The row's key is {fileId}:{rowNumber}; a key the row carries itself is ignored.
import { intakeViolations, requestHash, transactionShape, type TransactionInput } from "./transaction.js";

export const MAX_BATCH_ROWS = 500;
/** Errors reported per row; a row with more is still one rejected row. */
export const MAX_ROW_ERRORS = 5;

export interface RowError {
  readonly rowNumber: number;
  readonly field?: string;
  readonly issue: string;
}

export interface AcceptedRow {
  readonly ok: true;
  readonly rowNumber: number;
  readonly input: TransactionInput;
  readonly requestSha256: string;
}

export interface RejectedRow {
  readonly ok: false;
  readonly rowNumber: number;
  readonly errors: readonly RowError[];
}

export type RowVerdict = AcceptedRow | RejectedRow;

export function rowKey(fileId: string, rowNumber: number): string {
  return `${fileId}:${rowNumber}`;
}

function rejected(rowNumber: number, errors: readonly { field?: string; issue: string }[]): RejectedRow {
  return {
    ok: false,
    rowNumber,
    errors: errors.slice(0, MAX_ROW_ERRORS).map((e) => ({
      rowNumber,
      ...(e.field === undefined ? {} : { field: e.field }),
      issue: e.issue,
    })),
  };
}

/** The verdict on one row. Messages name the field and the rule, never the row's value. */
export function judgeRow(
  fileId: string,
  rowNumber: number,
  row: unknown,
  now: Date,
  currencies: ReadonlySet<string>,
): RowVerdict {
  if (row === null || typeof row !== "object" || Array.isArray(row)) {
    return rejected(rowNumber, [{ issue: "the row is not an object" }]);
  }
  const shaped = transactionShape.safeParse({ ...row, idempotencyKey: rowKey(fileId, rowNumber) });
  if (!shaped.success) {
    return rejected(
      rowNumber,
      shaped.error.issues.map((i) => {
        const field = i.path.join(".");
        return field === "" ? { issue: i.message } : { field, issue: i.message };
      }),
    );
  }
  const input: TransactionInput = shaped.data;
  const violations = intakeViolations(input, now, currencies);
  if (violations.length > 0) {
    return rejected(
      rowNumber,
      violations.map((v) => ({ field: v.field, issue: v.message })),
    );
  }
  return { ok: true, rowNumber, input, requestSha256: requestHash(input) };
}

/** A row whose key already holds a different transaction (the same content is an accepted repeat). */
export function differentContent(rowNumber: number): RowError {
  return { rowNumber, issue: "already submitted with different content" };
}
