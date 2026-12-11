-- V5: daily rollups (PROJECT.md §7.5, FR-INTEL-02) under tenant RLS, the classification fact columns they need, and
-- the cross-tenant lookup the scheduled run starts from (ADR-0016).

-- Expand: exposure counts by category, and high-severity signals per mentioned entity (§7.5 amended, slice 16b1).
ALTER TABLE analytics.fact_classifications
  ADD COLUMN categories TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN entity_ids UUID[] NOT NULL DEFAULT '{}';

CREATE TABLE analytics.rollup_entity_risk_daily (
  tenant_id        UUID NOT NULL,
  entity_id        UUID NOT NULL,
  day              DATE NOT NULL,
  txn_count        INT NOT NULL,
  mean_score       NUMERIC(5,2) NOT NULL,
  max_score        INT NOT NULL,
  high_plus_count  INT NOT NULL,
  case_count       INT NOT NULL,
  high_sev_signals INT NOT NULL,                     -- external/doc events ≥ HIGH mentioning entity
  computed_at      TIMESTAMPTZ NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, entity_id, day)
);

CREATE TABLE analytics.rollup_source_reliability_daily (
  tenant_id           UUID NOT NULL,
  source              TEXT NOT NULL,
  day                 DATE NOT NULL,
  event_count         INT NOT NULL,
  disagreement_count  INT NOT NULL,                  -- publisher_stated ≠ algorithm (both present)
  disagreement_rate   NUMERIC(5,4) NOT NULL,
  override_count      INT NOT NULL,
  p50_latency_ms      INT,
  p95_latency_ms      INT,
  computed_at         TIMESTAMPTZ NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, source, day)
);

CREATE TABLE analytics.rollup_exposure_daily (
  tenant_id     UUID NOT NULL,
  category      TEXT NOT NULL,                       -- REGULATORY, FINANCIAL, MNPI, event category
  day           DATE NOT NULL,
  event_count   INT NOT NULL,
  high_plus     INT NOT NULL,
  critical      INT NOT NULL,
  computed_at   TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, category, day)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['rollup_entity_risk_daily','rollup_source_reliability_daily','rollup_exposure_daily']
  LOOP
    EXECUTE format('ALTER TABLE analytics.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE analytics.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON analytics.%I USING (tenant_id = analytics.current_tenant())'
                   ' WITH CHECK (tenant_id = analytics.current_tenant())', t);
  END LOOP;
END $$;

-- Tenants with facts in a window: ids only. Every rollup then runs in that tenant's own transaction under RLS.
GRANT SELECT ON analytics.fact_risk_scores, analytics.fact_classifications, analytics.fact_case_events
  TO analytics_platform;
CREATE FUNCTION analytics.fact_tenants(p_from timestamptz, p_to timestamptz)
  RETURNS TABLE (tenant_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT f.tenant_id FROM analytics.fact_risk_scores f WHERE f.occurred_at >= p_from AND f.occurred_at < p_to
  UNION
  SELECT f.tenant_id FROM analytics.fact_classifications f WHERE f.occurred_at >= p_from AND f.occurred_at < p_to
  UNION
  SELECT f.tenant_id FROM analytics.fact_case_events f WHERE f.occurred_at >= p_from AND f.occurred_at < p_to
$$;
ALTER FUNCTION analytics.fact_tenants(timestamptz, timestamptz) OWNER TO analytics_platform;
-- Revoke and grant as the owner (V3's rule: a non-owner revoke is skipped with only a warning).
SET LOCAL ROLE analytics_platform;
REVOKE ALL ON FUNCTION analytics.fact_tenants(timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION analytics.fact_tenants(timestamptz, timestamptz) TO svc_analytics;
RESET ROLE;
