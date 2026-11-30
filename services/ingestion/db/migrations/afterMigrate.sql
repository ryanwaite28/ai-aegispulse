-- Flyway callback (runs after every migrate): keep the migration history read-only for the service role.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ingestion.flyway_schema_history FROM svc_ingestion;
GRANT SELECT ON ingestion.flyway_schema_history TO svc_ingestion;  -- readiness checks the schema version (NFR-11)

-- LibreDB Studio viewer (ADR-0021): read-only, column-level SELECT on this schema's tables, never the secret-bearing
-- columns (password/secret/token hashes, webhook ciphertext, wrapped keys, nonces). Re-applied after every migrate so
-- new tables are covered; a no-op where studio_reader does not exist (local compose). Runs as mig_ingestion (table owner).
DO $$
DECLARE t record; cols text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'studio_reader') THEN RETURN; END IF;
  EXECUTE 'GRANT USAGE ON SCHEMA ingestion TO studio_reader';
  FOR t IN SELECT c.oid, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'ingestion' AND c.relkind IN ('r', 'p', 'v', 'm') LOOP
    EXECUTE format('REVOKE ALL ON ingestion.%I FROM studio_reader', t.relname);
    SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO cols FROM pg_attribute
     WHERE attrelid = t.oid AND attnum > 0 AND NOT attisdropped
       AND attname !~ '^(password_hash|secret_hash|token_sha256|ciphertext|wrapped_data_key|nonce)$';
    IF cols IS NOT NULL THEN
      EXECUTE format('GRANT SELECT (%s) ON ingestion.%I TO studio_reader', cols, t.relname);
    END IF;
  END LOOP;
END
$$;
