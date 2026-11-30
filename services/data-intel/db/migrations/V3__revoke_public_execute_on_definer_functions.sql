-- V3: revoke PUBLIC EXECUTE from the cross-tenant SECURITY DEFINER functions (ADR-0016; found in the Phase 9a review).
-- The earlier per-function REVOKEs ran as mig_analytics after ownership had moved to analytics_platform: a non-owner revoke is
-- skipped with only a warning, so PUBLIC kept EXECUTE (callable by any role with USAGE on the schema, e.g. roles
-- holding pg_read_all_data). This revokes as the owner. EXECUTE stays with svc_analytics only.
-- Rule for later migrations: revoke and grant on a definer function *after* SET LOCAL ROLE analytics_platform.
SET LOCAL ROLE analytics_platform;
DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'analytics' AND p.prosecdef AND p.proowner = 'analytics_platform'::regrole
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO svc_analytics', f);
  END LOOP;
END
$$;
RESET ROLE;
