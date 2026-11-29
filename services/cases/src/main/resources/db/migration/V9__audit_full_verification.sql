-- V9 (security review M-3, FR-AUD-03): the weekly full re-verification walks every tenant's chain from seq 1, not only
-- the part after verified_seq, so a manipulated verified_seq or an edit to an already-verified row is still found.
-- Listing all chains is a cross-tenant read: one more SECURITY DEFINER function owned by cases_platform (ADR-0016).
CREATE FUNCTION cases.audit_chains_all() RETURNS TABLE (tenant_id uuid, last_seq bigint, verified_seq bigint)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT h.tenant_id, h.last_seq, h.verified_seq FROM cases.audit_chain_heads h
$$;
ALTER FUNCTION cases.audit_chains_all() OWNER TO cases_platform;
REVOKE ALL ON FUNCTION cases.audit_chains_all() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cases.audit_chains_all() TO svc_cases;
