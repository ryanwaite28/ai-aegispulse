-- V8: evaluation runs (PROJECT.md §7.5, FR-EVAL-02, FR-INTEL-05). One row per (run key, component); a rerun of the same
-- commit and dataset inserts nothing. Platform-level (no tenant_id): the golden set is synthetic and holds no tenant
-- data, so the table has no RLS, like the outbox.
CREATE TABLE analytics.eval_runs (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_key           TEXT NOT NULL,                   -- git sha + dataset version (idempotency)
  git_sha           TEXT NOT NULL,
  dataset_version   TEXT NOT NULL,
  component         TEXT NOT NULL CHECK (component IN ('EXTRACTION','SCANNER','SCORING','WEBHOOK_ADVERSARIAL','IDEMPOTENCY')),
  component_version TEXT NOT NULL,
  metrics           JSONB NOT NULL,                  -- precision/recall/f1/etc.
  passed            BOOLEAN NOT NULL,
  report_key        TEXT,                            -- object-store key of full report
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX ux_eval_runs_key ON analytics.eval_runs (run_key, component);
-- listEvalRuns pages newest first.
CREATE INDEX ix_eval_runs_created ON analytics.eval_runs (created_at DESC, id DESC);
-- Evaluation history is append-only for the service role (the default privileges grant all DML).
REVOKE UPDATE, DELETE, TRUNCATE ON analytics.eval_runs FROM svc_analytics;
