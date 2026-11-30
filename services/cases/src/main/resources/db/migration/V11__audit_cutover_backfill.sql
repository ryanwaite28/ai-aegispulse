-- V11 (ADR-0019 fix): V10's cutover snapshot read cases.audit_chain_heads, which has FORCE ROW LEVEL SECURITY, so even
-- the owning migration role saw no rows and the cutover stayed empty: every pre-V10 (unkeyed) entry would then fail
-- verification. Backfill it from the log itself — per chain, the highest unkeyed seq — with FORCE lifted only for the
-- duration of this migration transaction (the owner then bypasses RLS; svc_cases is never the owner).
ALTER TABLE cases.audit_log NO FORCE ROW LEVEL SECURITY;
ALTER TABLE cases.audit_chain_cutover NO FORCE ROW LEVEL SECURITY;

INSERT INTO cases.audit_chain_cutover (tenant_id, last_unkeyed_seq)
  SELECT tenant_id, max(seq) FROM cases.audit_log WHERE hash_alg = 'sha256' GROUP BY tenant_id
  ON CONFLICT (tenant_id) DO UPDATE SET last_unkeyed_seq = GREATEST(cases.audit_chain_cutover.last_unkeyed_seq,
                                                                    EXCLUDED.last_unkeyed_seq);

ALTER TABLE cases.audit_log FORCE ROW LEVEL SECURITY;
ALTER TABLE cases.audit_chain_cutover FORCE ROW LEVEL SECURITY;
