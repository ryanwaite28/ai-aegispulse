-- V9: cross-tenant lookup for the connector poller (FR-CON-02, ADR-0016): a SECURITY DEFINER function owned by the
-- NOLOGIN BYPASSRLS role ingestion_platform, fixed search_path, EXECUTE for svc_ingestion only. No table changes.
-- It returns ids only; every read and write of a connector's data then happens in that tenant's own transaction.
GRANT SELECT ON ingestion.connectors TO ingestion_platform;

CREATE FUNCTION ingestion.due_connectors(p_now timestamptz, p_limit integer)
  RETURNS TABLE (connector_id uuid, tenant_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT c.id, c.tenant_id FROM ingestion.connectors c
   WHERE c.status = 'ACTIVE' AND c.deleted_at IS NULL AND c.next_run_at <= p_now
   ORDER BY c.next_run_at, c.id
   LIMIT greatest(1, least(p_limit, 500))
$$;
ALTER FUNCTION ingestion.due_connectors(timestamptz, integer) OWNER TO ingestion_platform;
REVOKE ALL ON FUNCTION ingestion.due_connectors(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ingestion.due_connectors(timestamptz, integer) TO svc_ingestion;
