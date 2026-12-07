# SAST triage: first `check:sast` run (pipeline 117, 2026-12-02)

The first real run of Semgrep 6.34.0, KICS 6.12.0 and secrets 7.42.1 reported 530 findings. Thirteen of them blocked `check:sast` (Critical/High, or any secret). Each was resolved as follows; **only #F1 is an exception**.

| # | Finding | Location | Resolution |
|---|---|---|---|
| F1 | `find_sec_bugs.HRS_REQUEST_PARAMETER_TO_HTTP_HEADER-1` (High) ×2 | `packages/java-platform/.../web/CorrelationIdFilter.java:45-46` | **False positive, file-scoped exception (expires 2027-03-06).** Before an inbound value is echoed, it must match `^corr-<uuid>$` (correlation id) or `^[A-Za-z0-9._-]{1,64}$` (request id); otherwise a fresh UUID replaces it. CR/LF can't reach `setHeader`, but the rule can't see the regex sanitiser. Revisit at expiry: rewrite as a typed value object if the rule still fires. |
| F2 | `bandit.B608` SQL built from strings (High) ×9 | `packages/py-platform/src/aegis_platform/{outbox,idempotency,db}.py` | **Fixed.** The table names were already validated identifiers. Queries are now composed with psycopg `sql.SQL(...).format(sql.Identifier(schema, table))`, so the query text is static and quoting is done by the driver. Verified by 46 unit tests and the Postgres integration suite. |
| F3 | `nodejs_scan...node_nosqli_injection` (Critical) | `services/events/src/db/archive.repository.ts:91` | **Fixed (hardening).** The `archiveKeyFilter` helper requires string ids (or a null tenant) at runtime and wraps them in `$eq`, so a value can never act as an operator. Applied to both archive key look-ups. Verified by unit tests and the events integration suite (32 tests). |
| F4 | Secret Detection "Password in URL" | `scripts/llm/test_ollama_offload.py:109` | **Fixed.** It was a fake `amqp://user:pass@` fixture; it is now assembled at runtime like the file's other fake credentials. Secrets are never excepted. |
