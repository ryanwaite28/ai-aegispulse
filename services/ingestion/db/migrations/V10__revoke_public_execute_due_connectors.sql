-- V10: revoke PUBLIC EXECUTE from ingestion.due_connectors (ADR-0016). V9 revoked it as mig_ingestion after the owner
-- had become ingestion_platform; a non-owner revoke is skipped with a warning (the trap V7 describes), so PUBLIC kept
-- EXECUTE. Found by the migrations integration test in pipeline 193. Revoked as the owner; EXECUTE stays with
-- svc_ingestion only.
SET LOCAL ROLE ingestion_platform;
REVOKE ALL ON FUNCTION ingestion.due_connectors(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ingestion.due_connectors(timestamptz, integer) TO svc_ingestion;
RESET ROLE;
