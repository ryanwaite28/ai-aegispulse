-- V6: analytics.fact_tenants covers all five fact tables (FR-INTEL-06 exports extraction and file-status facts too;
-- V5 covered the three the rollups read). Same contract: tenant ids only (ADR-0016).
-- mig_analytics holds analytics_platform WITH INHERIT FALSE: it may SET ROLE but is not an owner, so the function is
-- replaced, revoked and granted as analytics_platform (which has CREATE on the schema).
GRANT SELECT ON analytics.fact_extractions, analytics.fact_file_status TO analytics_platform;
SET LOCAL ROLE analytics_platform;
CREATE OR REPLACE FUNCTION analytics.fact_tenants(p_from timestamptz, p_to timestamptz)
  RETURNS TABLE (tenant_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT f.tenant_id FROM analytics.fact_risk_scores f WHERE f.occurred_at >= p_from AND f.occurred_at < p_to
  UNION
  SELECT f.tenant_id FROM analytics.fact_classifications f WHERE f.occurred_at >= p_from AND f.occurred_at < p_to
  UNION
  SELECT f.tenant_id FROM analytics.fact_case_events f WHERE f.occurred_at >= p_from AND f.occurred_at < p_to
  UNION
  SELECT f.tenant_id FROM analytics.fact_extractions f WHERE f.occurred_at >= p_from AND f.occurred_at < p_to
  UNION
  SELECT f.tenant_id FROM analytics.fact_file_status f WHERE f.occurred_at >= p_from AND f.occurred_at < p_to
$$;
REVOKE ALL ON FUNCTION analytics.fact_tenants(timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION analytics.fact_tenants(timestamptz, timestamptz) TO svc_analytics;
RESET ROLE;
