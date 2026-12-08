/** PostgreSQL `unique_violation` (23505), as node-postgres reports it. */
export function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "23505";
}

/**
 * Keyset order of the management lists. The cursor carries created_at as an ISO string (milliseconds); the column has
 * microseconds. Paging compares at the cursor's precision, or the last row of a page would come back as the first of
 * the next.
 */
export const PAGE_ORDER = "date_trunc('milliseconds', created_at), id";
