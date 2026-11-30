-- V6: revoke PUBLIC EXECUTE from the cross-tenant SECURITY DEFINER functions (ADR-0016; found in the Phase 9a review).
-- The earlier per-function REVOKEs ran as mig_files after ownership had moved to files_platform: a non-owner revoke is
-- skipped with only a warning, so PUBLIC kept EXECUTE (callable by any role with USAGE on the schema, e.g. roles
-- holding pg_read_all_data). This revokes as the owner. EXECUTE stays with svc_files only.
-- Rule for later migrations: revoke and grant on a definer function *after* SET LOCAL ROLE files_platform.
SET LOCAL ROLE files_platform;
DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'files' AND p.prosecdef AND p.proowner = 'files_platform'::regrole
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO svc_files', f);
  END LOOP;
END
$$;
RESET ROLE;
