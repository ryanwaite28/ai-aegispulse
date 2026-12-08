-- V8: connectors and their durable item dedup (PROJECT.md §7.2; FR-CON-01..04) under tenant RLS (§7.0, ADR-0016).
-- §11 names this migration V5__connectors.sql; V5 to V7 were taken by later webhook and transaction work.
-- connector_key is unique per tenant among non-deleted connectors: a deleted connector's key can be used again.
CREATE TABLE ingestion.connectors (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              UUID NOT NULL,                -- registry tenant (no cross-schema FK by design)
  connector_key          TEXT NOT NULL CHECK (connector_key ~ '^[a-z0-9-]{3,60}$'),
  kind                   TEXT NOT NULL CHECK (kind IN ('RSS','ATOM','SEC_EDGAR_ATOM','JSON_FEED')),
  url                    TEXT NOT NULL CHECK (url LIKE 'https://%'),
  allowed_hosts          TEXT[] NOT NULL,
  interval_minutes       INT NOT NULL CHECK (interval_minutes BETWEEN 15 AND 1440),
  default_category       TEXT NOT NULL,
  trust_level            TEXT NOT NULL DEFAULT 'UNTRUSTED' CHECK (trust_level IN ('TRUSTED','UNTRUSTED')),
  mapping                JSONB,                        -- JSONPath map for JSON_FEED
  status                 TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','DISABLED','PAUSED_ERROR')),
  etag                   TEXT,
  last_modified          TEXT,
  last_item_published_at TIMESTAMPTZ,
  last_run_at            TIMESTAMPTZ,
  next_run_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  consecutive_failures   INT NOT NULL DEFAULT 0,
  last_error             TEXT,
  deleted_at             TIMESTAMPTZ,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX ux_connectors_tenant_key ON ingestion.connectors (tenant_id, connector_key) WHERE deleted_at IS NULL;
CREATE INDEX ix_connectors_due ON ingestion.connectors (next_run_at) WHERE status = 'ACTIVE' AND deleted_at IS NULL;
CREATE INDEX ix_connectors_tenant_created ON ingestion.connectors (tenant_id, created_at, id);  -- keyset list
CREATE TRIGGER trg_connectors_updated_at BEFORE UPDATE ON ingestion.connectors
  FOR EACH ROW EXECUTE FUNCTION ingestion.set_updated_at();

CREATE TABLE ingestion.connector_items (            -- durable dedup of feed items
  tenant_id       UUID NOT NULL,
  connector_id    UUID NOT NULL REFERENCES ingestion.connectors(id),
  idempotency_key TEXT NOT NULL,                    -- connector:{key}:{externalId}:v1
  event_id        UUID NOT NULL,
  external_id     TEXT NOT NULL,
  published_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, idempotency_key)
);
CREATE INDEX ix_connector_items_connector ON ingestion.connector_items (connector_id, created_at DESC);

ALTER TABLE ingestion.connectors ENABLE ROW LEVEL SECURITY;
ALTER TABLE ingestion.connectors FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ingestion.connectors
  USING (tenant_id = ingestion.current_tenant())
  WITH CHECK (tenant_id = ingestion.current_tenant());
ALTER TABLE ingestion.connector_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE ingestion.connector_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ingestion.connector_items
  USING (tenant_id = ingestion.current_tenant())
  WITH CHECK (tenant_id = ingestion.current_tenant());
