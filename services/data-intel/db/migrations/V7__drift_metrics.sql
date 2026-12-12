-- V7: drift metrics (PROJECT.md §7.5, FR-INTEL-03) under tenant RLS. One row per (tenant, metric, scope, window end):
-- a rerun of the same day inserts nothing and emits nothing.
CREATE TABLE analytics.drift_metrics (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID,                                  -- null = platform-wide
  metric      TEXT NOT NULL CHECK (metric IN ('RISK_SCORE_PSI','EXTRACTION_CONFIDENCE_DROP','SEVERITY_DISAGREEMENT_RATE')),
  scope       TEXT NOT NULL,                         -- model version / source / extractor version
  window_start TIMESTAMPTZ NOT NULL,
  window_end   TIMESTAMPTZ NOT NULL,
  value       NUMERIC(8,4) NOT NULL,
  threshold   NUMERIC(8,4) NOT NULL,
  severity    TEXT NOT NULL CHECK (severity IN ('NONE','MEDIUM','HIGH')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX ux_drift_window ON analytics.drift_metrics (coalesce(tenant_id,'00000000-0000-0000-0000-000000000000'), metric, scope, window_end);
CREATE INDEX ix_drift_breaches ON analytics.drift_metrics (created_at DESC) WHERE severity <> 'NONE';

ALTER TABLE analytics.drift_metrics ENABLE ROW LEVEL SECURITY;
ALTER TABLE analytics.drift_metrics FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON analytics.drift_metrics
  USING (tenant_id = analytics.current_tenant()) WITH CHECK (tenant_id = analytics.current_tenant());
