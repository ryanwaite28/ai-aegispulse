# ADR-0019 — Keyed audit hash chain (HMAC-SHA256, key outside the database)

- **Status:** Accepted
- **Date:** 2026-11-29
- **Deciders:** Ryan M. Waite
- **PROJECT.md sections affected:** FR-AUD-01, FR-AUD-03, §7.4 (`cases.audit_log`, `cases.audit_chain_cutover`), §10.4, §9.3 step 4 (Infisical secrets)
- **Related FR/NFR:** FR-AUD-01, FR-AUD-03, NFR-06; security review M-3 (Phase 8)

## Context
The audit chain (FR-AUD-01) hashed each entry with plain SHA-256 over its canonical JSON and the previous hash. The `svc_cases` role can only append: it has no UPDATE/DELETE grants, and triggers reject mutation. But because the hash is unkeyed and computed by the writer, anyone holding the `svc_cases` **database** credentials could append a forged entry that verifies. Realistic holders are a leaked password, a SQL-injection foothold, or a DBA.

Product decision: audit integrity is level 1 of the value hierarchy (trust and auditability). The compliance-auditor persona's job is to prove the log was not altered by anyone, including the platform's own staff. Accepting the residual (option C) fails that job.

## Decision
We will key the chain. New entries are hashed `HMAC-SHA256(key, canonicalJSON(entry without hash) ‖ prevHash)`, where:
- **The key never lives in the database.** It comes from `AUDIT_HMAC_KEYS` (`kid:base64key[,…]`, at least 32 bytes each: Infisical in dev/prod, generated locally). `AUDIT_HMAC_KEY_ID` names the current key. Cases refuses to start without a usable current key.
- **Each entry records its algorithm and key id.** The columns are `hash_alg` and `hash_key_id`, and both are inside the keyed hash, so they cannot be swapped. Rotation adds a key and moves the id. Every key ever used stays listed, because verification of old entries needs it.
- **Existing entries stay unkeyed and still verify.** A V10 migration fixes the cutover per chain in `cases.audit_chain_cutover` (`last_unkeyed_seq`). The table is owned by the migration role, and `svc_cases` can only read it. Verification refuses any unkeyed entry above the cutover, so an attacker cannot append a "legacy" entry. Chains created after V10 must be keyed from seq 1.
- **An entry under an unknown key id is a break.**

## Options considered
| Option | Pros | Cons |
|---|---|---|
| A (chosen): HMAC-SHA256 with the key outside the DB, per-row algorithm and key id, migration-fixed cutover | Blocks the DB-credential attacker (append and rewrite); no new runtime or infrastructure; verification stays in cases (FR-AUD-03 API unchanged) | A key to manage and rotate, and it must never be lost; does not stop an attacker who controls the running cases process (it holds the key) |
| B: external anchoring (signed chain heads published to object storage or an event) | Detects tail truncation and restore-from-old-backup | Does not stop new forged appends at all (the writer anchors whatever it wrote); needs a store outside cases' write reach |
| C: accept and document | No work | Fails the auditor's job; level-1 value |

## Consequences
- Positive: holding only DB credentials no longer lets anyone forge or rewrite the chain undetected. Together with the M-3 hardening (head-hash check, weekly full re-verification), tampering by the DB role is detected.
- Negative / accepted risks:
  - An attacker who controls the running cases process (memory or env) can still forge, because the process holds the key.
  - Losing a key makes the entries it signed unverifiable, so keys are append-only in Infisical and in the local `.env` (the generator never replaces one).
  - Tail truncation (dropping the newest entries and the head together) is not detected by the keyed chain alone. Option B would catch it, so it is recorded as a follow-up.
- Follow-up work (with phase):
  - Phase 9 (MB-16): generate `AUDIT_HMAC_KEYS` (`{env}-1:<32 random bytes, base64>`) and `AUDIT_HMAC_KEY_ID` in Infisical for Development and Production, and never regenerate them.
  - Phase 9 (backups and restore drill, NFR-12): option B anchoring of chain heads to the backups bucket, to detect truncation and restore-from-an-old-backup.

## Implementation note (2026-11-29)
V10's cutover snapshot read `audit_chain_heads` under FORCE RLS and came back empty, even for the owning migration role. V11 backfills the cutover from `audit_log` (the highest unkeyed seq per chain) with FORCE lifted for the migration only. Lesson for every later data backfill in an RLS schema: read under the owner with FORCE lifted inside the migration, or through a `cases_platform` definer function.

## Verification
- Unit: key parsing refuses short, duplicate, malformed and missing-current keys; the HMAC is key-dependent and differs from the plain hash.
- Integration (`CasesIT`, the datasource is the `svc_cases` role itself):
  - a correctly SHA-256-hashed entry appended by that role is a break;
  - an entry labelled with the current key id but hashed under a guessed key is a break;
  - a pre-cutover unkeyed entry still verifies, keyed entries follow it, and an unkeyed entry above the cutover is a break;
  - the role cannot change the cutover;
  - every entry the service writes is keyed.
- Runtime: on the local stack, existing (pre-V10) chains still verify after the migration, and new entries are `hmac-sha256`.
