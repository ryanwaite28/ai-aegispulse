-- V10 (ADR-0019, security review M-3 residual): keyed audit chain. New entries hash with HMAC-SHA256 under a key that
-- never lives in the database, so a holder of svc_cases DB credentials can no longer append well-formed entries.
-- Existing entries stay SHA-256 ("legacy") and still verify; ALTER ... ADD COLUMN does not rewrite rows, so the
-- append-only triggers are untouched.
ALTER TABLE cases.audit_log ADD COLUMN hash_alg TEXT NOT NULL DEFAULT 'sha256' CHECK (hash_alg IN ('sha256', 'hmac-sha256'));
ALTER TABLE cases.audit_log ADD COLUMN hash_key_id TEXT;
ALTER TABLE cases.audit_log ALTER COLUMN hash_alg DROP DEFAULT; -- every new insert names its algorithm
ALTER TABLE cases.audit_log ADD CONSTRAINT ck_audit_key_id CHECK ((hash_alg = 'hmac-sha256') = (hash_key_id IS NOT NULL));

-- The cutover, fixed by this migration: per chain, the last seq that may be unkeyed. Verification refuses an unkeyed
-- entry above it, so an attacker cannot append a "legacy" entry. Owned by the migration role; svc_cases reads only.
CREATE TABLE cases.audit_chain_cutover (
  tenant_id         UUID PRIMARY KEY,
  last_unkeyed_seq  BIGINT NOT NULL
);
INSERT INTO cases.audit_chain_cutover (tenant_id, last_unkeyed_seq)
  SELECT tenant_id, last_seq FROM cases.audit_chain_heads;
ALTER TABLE cases.audit_chain_cutover ENABLE ROW LEVEL SECURITY;
ALTER TABLE cases.audit_chain_cutover FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON cases.audit_chain_cutover
  USING (tenant_id = cases.current_tenant()) WITH CHECK (tenant_id = cases.current_tenant());
REVOKE ALL ON cases.audit_chain_cutover FROM svc_cases;
GRANT SELECT ON cases.audit_chain_cutover TO svc_cases;
