"""Fixtures for ci/semgrep/aegispulse.yaml (`semgrep --test`)."""
import hmac

from psycopg import sql


def compare(signature, expected_signature, account, presented):
    # ok: aegispulse.secret-compare-not-constant-time-python
    if signature is None or signature == "":
        return False
    # ruleid: aegispulse.secret-compare-not-constant-time-python
    if signature == expected_signature:
        return True
    # ruleid: aegispulse.secret-compare-not-constant-time-python
    if account.token_hash != presented:
        return False
    # ok: aegispulse.secret-compare-not-constant-time-python
    return hmac.compare_digest(signature, expected_signature)


async def sql(conn, tenant_id, name):
    # ok: aegispulse.sql-built-from-strings-python
    await conn.fetch("SELECT id FROM risk.scores WHERE tenant_id = $1", tenant_id)
    # ruleid: aegispulse.sql-built-from-strings-python
    await conn.fetch(f"SELECT id FROM risk.scores WHERE name = '{name}'")
    # ruleid: aegispulse.sql-built-from-strings-python
    await conn.execute("DELETE FROM risk.scores WHERE name = '%s'" % name)
    # ruleid: aegispulse.sql-built-from-strings-python
    await conn.execute("DELETE FROM risk.scores WHERE name = '{}'".format(name))
    # ruleid: aegispulse.sql-built-from-strings-python
    await conn.fetchval("SELECT 1 FROM " + name)
    # ok: aegispulse.sql-built-from-strings-python
    await conn.execute(sql.SQL("DELETE FROM {} WHERE tenant_id = %s").format(sql.Identifier("risk", "scores")), (tenant_id,))


def keys(tenant_id, file_id, upload, client):
    # ok: aegispulse.object-key-from-filename-python
    storage_key = f"tenants/{tenant_id}/files/{file_id}"
    # ruleid: aegispulse.object-key-from-filename-python
    object_key = f"tenants/{tenant_id}/{upload.filename}"
    # ruleid: aegispulse.object-key-from-filename-python
    client.put_object(Bucket="b", Key=f"uploads/{upload.filename}")
    # ok: aegispulse.object-key-from-filename-python
    label = f"file {upload.filename}"
    return storage_key, object_key, label
