-- V4: fact tables (PROJECT.md §7.5, FR-INTEL-01) under tenant RLS (§7.0, ADR-0016). §11 names "V2–V4" for facts,
-- rollups, drift and eval runs; V2 and V3 were taken by the RLS bypass and the definer-function revoke, so the facts
-- are V4 and the rest follow. One row per source event, keyed by its eventId (idempotent ingestion).
CREATE TABLE analytics.fact_risk_scores (
  event_id        UUID PRIMARY KEY,                 -- risk.evaluation.recorded eventId (idempotency)
  tenant_id       UUID NOT NULL,
  evaluation_id   UUID NOT NULL,
  score           INT NOT NULL,
  band            TEXT NOT NULL,
  model_version   TEXT NOT NULL,
  entity_ids      UUID[] NOT NULL DEFAULT '{}',
  occurred_at     TIMESTAMPTZ NOT NULL,
  latency_ms      INT,                               -- recorded - txn occurred
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX ix_frs_tenant_time ON analytics.fact_risk_scores (tenant_id, occurred_at);
CREATE INDEX ix_frs_model ON analytics.fact_risk_scores (model_version, occurred_at);

CREATE TABLE analytics.fact_classifications (
  event_id                   UUID PRIMARY KEY,      -- classification.finalized/overridden eventId
  tenant_id                  UUID NOT NULL,
  subject_event_id           UUID NOT NULL,
  subject_event_type         TEXT NOT NULL,
  source                     TEXT NOT NULL,
  publisher_stated_severity  TEXT,
  algorithm_severity         TEXT NOT NULL,
  final_severity             TEXT NOT NULL,
  algorithm_confidence       NUMERIC(4,3),
  classification_source      TEXT NOT NULL,
  classifier_version         TEXT,
  rule_version               TEXT NOT NULL,
  overridden                 BOOLEAN NOT NULL DEFAULT FALSE,
  ingest_latency_ms          INT,                    -- ingestedAt - occurredAt
  archive_latency_ms         INT,                    -- archivedAt - ingestedAt
  occurred_at                TIMESTAMPTZ NOT NULL,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX ix_fc_tenant_source_time ON analytics.fact_classifications (tenant_id, source, occurred_at);
CREATE INDEX ix_fc_subject ON analytics.fact_classifications (tenant_id, subject_event_id, occurred_at DESC);

CREATE TABLE analytics.fact_extractions (
  event_id           UUID PRIMARY KEY,
  tenant_id          UUID NOT NULL,
  file_id            UUID NOT NULL,
  extractor_version  TEXT NOT NULL,
  result_status      TEXT NOT NULL,
  confidence         NUMERIC(4,3) NOT NULL,
  entity_count       INT NOT NULL,
  red_flag_count     INT NOT NULL,
  processing_ms      INT,
  occurred_at        TIMESTAMPTZ NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX ix_fe_tenant_time ON analytics.fact_extractions (tenant_id, occurred_at);

CREATE TABLE analytics.fact_case_events (
  event_id        UUID PRIMARY KEY,
  tenant_id       UUID NOT NULL,
  case_id         UUID NOT NULL,
  case_type       TEXT NOT NULL,
  event_type      TEXT NOT NULL,                    -- case.opened|transitioned|...|disposition.recorded
  to_status       TEXT,
  severity        TEXT,
  disposition     TEXT,
  model_versions  TEXT[] NOT NULL DEFAULT '{}',
  rule_versions   TEXT[] NOT NULL DEFAULT '{}',
  policy_version  TEXT,
  entity_ids      UUID[] NOT NULL DEFAULT '{}',
  occurred_at     TIMESTAMPTZ NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX ix_fce_tenant_time ON analytics.fact_case_events (tenant_id, occurred_at);
CREATE INDEX ix_fce_disposition ON analytics.fact_case_events (tenant_id, disposition) WHERE disposition IS NOT NULL;

CREATE TABLE analytics.fact_file_status (
  event_id     UUID PRIMARY KEY,
  tenant_id    UUID NOT NULL,
  file_id      UUID NOT NULL,
  from_status  TEXT,
  to_status    TEXT NOT NULL,
  occurred_at  TIMESTAMPTZ NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX ix_ffs_tenant_time ON analytics.fact_file_status (tenant_id, occurred_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['fact_risk_scores','fact_classifications','fact_extractions','fact_case_events','fact_file_status']
  LOOP
    EXECUTE format('ALTER TABLE analytics.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE analytics.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON analytics.%I USING (tenant_id = analytics.current_tenant())'
                   ' WITH CHECK (tenant_id = analytics.current_tenant())', t);
  END LOOP;
END $$;
