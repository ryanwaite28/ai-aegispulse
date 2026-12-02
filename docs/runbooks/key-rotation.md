# Runbook — key and credential rotation (FR-AUTH-05, ADR-0010, ADR-0012, ADR-0017, ADR-0019)

Values are never pasted into tickets, chat or AI prompts. Every step changes Infisical (or the local `.env`) and restarts pods.

## A. Signing key: every 90 days, or immediately on suspected compromise
The registry signs with `JWT_SIGNING_KEY_CURRENT_PEM` under `JWT_SIGNING_KEY_CURRENT_KID`. At startup it registers that key as `CURRENT` in `registry.signing_keys` and demotes the former key to `PREVIOUS`. The previous key stays in the JWKS for 24 h, so tokens it signed (≤ 15 min lifetime) keep verifying.

1. **Prepare** (environment `E` = dev, then prod). In the operator's MB-03 shell:
   - generate a new RSA-2048 PKCS#8 key: `openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048`, piped straight into Infisical, never written to disk unencrypted;
   - copy the current `JWT_SIGNING_KEY_CURRENT_PEM` into `JWT_SIGNING_KEY_PREVIOUS_PEM` as the **rollback copy** (the registry does not read it);
   - set `JWT_SIGNING_KEY_CURRENT_PEM` to the new key and `JWT_SIGNING_KEY_CURRENT_KID` to a new id, e.g. `prod-2027-02`. A kid is never reused for different key material, and the registry refuses to start if one is.
2. **Roll out.** The Infisical Operator resyncs `aegispulse-registry-secrets`. Restart the registry Deployment (`kubectl rollout restart`, dev first). Replicas serialize registration with an advisory lock.
3. **Verify.**
   - `curl https://aegispulse-api.<domain>/.well-known/jwks.json` lists the new kid first and the old kid second.
   - A fresh login's access token carries the new `kid`, and calls to every runtime succeed.
4. **Expect.** Verifiers refetch the JWKS on an unknown kid, at most once per 5 s (all three kits). A token with the new kid can get a 401 for up to 5 s after a verifier's previous fetch, and callers retry. The 2026-11-23 local drill at the original 30 s cooldown showed exactly this, which is why the cooldown was cut to 5 s. Tokens signed by the old key keep working until they expire.
5. **After 24 h.** The next registry start marks the old key `RETIRED` and it leaves the JWKS. Delete `JWT_SIGNING_KEY_PREVIOUS_PEM`.
6. **Rollback** (within the window): set `CURRENT_PEM`/`CURRENT_KID` back to the rollback copy and its old kid, then restart. The old kid becomes `CURRENT` again.

**Compromise:** the 24 h publication window must not apply to a compromised key, which has to stop verifying at once. Rotate as above, then:
- set its row to `status = 'RETIRED'` with a reviewed one-off SQL change;
- flush `auth:jwks:cache`;
- revoke all refresh families. Users log in again.

## B. SERVICE client secrets: per runtime, at least yearly or on exposure
Each runtime folder owns `SERVICE_CLIENT_SECRET`. Registry `/registry` holds references to these (`SERVICE_CLIENT_SECRET_{RUNTIME}`), so a change is made **once**.
1. Generate a new value in the runtime's folder, e.g. `/files` (`openssl rand -hex 32`, piped into Infisical).
2. Restart the **registry first**. At startup it finds the value doesn't match the open verifier, inserts a new verifier, and keeps the old one valid for 24 h. The log shows `service_account.secret_reconciled clientId=svc-files`.
3. Restart the runtime. It requests tokens with the new secret.
4. After 24 h the old verifier expires by itself.

On exposure, also rotate the signing key (A), because SERVICE tokens already issued stay valid ≤ 15 min.

## C. INTEGRATION client secrets
These are tenant-owned. A TENANT_ADMIN uses `POST /v1/service-accounts/{id}/rotate-secret`: the new secret is shown once and the previous one is valid for 24 h. To revoke immediately, use `DELETE /v1/service-accounts/{id}`.

## Drill (Phase 2 exit evidence)
`JwksIT.FR_AUTH_05_rotationDrill` and `ClientCredentialsIT.FR_TEN_07_secretReconciliationRotatesInWithA24hGrace` cover the mechanics with a controlled clock. The environment drill is run on dev and recorded in `docs/evidence/phase-02.md`: A.1–A.3 plus a token from the previous key accepted.

## D. Generated data-store and broker passwords (Phase 9b)
These cover Postgres `svc_*`/`mig_*`/`backup_reader`, Mongo users, Redis ACL users, object-store keys and RabbitMQ users. The **store** holds the truth, and Infisical must match it.
1. **New value:** in the MB-03 shell, run `uv run python -I scripts/infisical/seed.py --env E --rotate <folder>/<KEY>`. For example, `postgres/PG_SVC_PASSWORD_FILES` gives Infisical a new random value; nothing is printed.
2. **Apply it in the store,** as its admin, reading the value from Infisical in the same shell, never typed or echoed:
   - Postgres: `ALTER ROLE svc_files PASSWORD …`.
   - Mongo: `db.changeUserPassword('svc_events', …)`.
   - RabbitMQ: `rabbitmqctl change_password svc_files-dev …` (MB-09 tooling).
   - Redis and the object store: their configs are rendered from the Secret at pod start, so restart that StatefulSet after the operator resyncs.
3. **Restart the consumers** (`kubectl rollout restart`): every runtime whose folder references the key. The catalog's `references` section shows which, e.g. `files/PG_PASSWORD` → `${E.postgres.PG_SVC_PASSWORD_FILES}`.
   - Between steps 2 and 3, new connections from old pods fail and pods restart. Existing pooled connections keep working.
   - Do it in a quiet window, dev first.
4. **Verify:** every `/readyz` returns 200 and the CronJobs succeed.

Init scripts never re-run on an existing volume, so they never apply a rotation. That is why step 2 exists.

## E. Webhook KEK (`INGESTION_KEK_BASE64`, `INGESTION_KEK_VERSION`)
**Current limitation (tracked in PROJECT.md Phase 9 "Review follow-ups"):** ingestion holds exactly one KEK, and `open()` refuses a secret sealed under another version. There is no re-wrap job yet. Changing the KEK therefore makes every existing webhook signing secret unreadable, so those deliveries fail verification.

Until the re-wrap job exists, the only safe procedure is the **compromise path**:
1. Rotate the KEK (new value, `INGESTION_KEK_VERSION` + 1), then restart ingestion.
2. Have every tenant rotate each source's signing secret (`POST …/rotate-secret`). The new secret is sealed under the new KEK; the previous slot cannot be opened, so there is no 24 h overlap.
3. Tenants are told in advance. This is a planned outage of webhook verification per source until it is rotated.

## F. Audit HMAC keys (ADR-0019, MB-16)
Keys are **only ever added**:
1. Append `E-N:<32 random bytes, base64>` to `AUDIT_HMAC_KEYS`.
2. Set `AUDIT_HMAC_KEY_ID` to the new id.
3. Restart cases.

Old entries keep verifying with their key. Removing a key breaks verification of every entry it signed; never do it.

## G. Other secrets
- **LibreDB Studio viewer** (`PG_STUDIO_PASSWORD`, `MONGO_STUDIO_PASSWORD`): follow MB-17 "Rotate" in `manual-bootstrap.md`.
- **OpenObserve ingestion token** (`observability/OTEL_EXPORTER_OTLP_HEADERS`): the owner replaces it in the UI. Every runtime references it, so restart them all.
- **ntfy token, Anthropic key:** the owner replaces them; restart orchestrator or the scanner.
- **Cloudflare DNS token** (`cert-manager/cloudflare-dns-token`, MB-20). Create a new token with the same scope, replace the Secret's `api-token`, then revoke the old token. The certificate itself needs no action.
- **CI deployer tokens** (`AEGIS_DEPLOY_SA_TOKEN_{DEV,PROD}`, bound tokens valid one year, MB-12). Mint a new one with `kubectl -n <ns> create token aegispulse-ci-deployer --duration=8760h` and replace the GitLab variable. The old token keeps working until it expires. To cut it off early, rotate the ServiceAccount: delete and re-create it from the bootstrap, then re-mint.
- **Infisical operator credential** (`aegispulse-infisical-universal-auth` in each namespace, ADR-0012 addendum 2026-12-01). Rotate yearly or on exposure:
  - run `uv run python -I scripts/infisical/operator_identities.py --env E --rotate` from the MB-03 shell;
  - the script mints a new client secret, replaces the Secret, and revokes the old secrets;
  - the operator uses the new credential at its next login, and workloads need no restart.

After any Infisical change, the operator resyncs the Secret within `resyncInterval` (60 s). Pods read env only at start. In dev and prod, the operator then restarts every Deployment that uses the changed Secret automatically (`secrets.infisical.com/auto-reload`, `components/secret-reload`), so no manual restarts are needed. Data-store StatefulSets are excluded on purpose: their passwords change in the store itself (section D).
