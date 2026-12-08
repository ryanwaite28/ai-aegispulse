"""FR-TXN-02: transaction batch files — reading, numbering, chunks, the use case and the Ingestion client."""

import json
from typing import Any

import httpx
import pytest

from aegis_extract.domain import batch
from aegis_extract.domain.batch import ChunkVerdict, Rejection, RowIssue, UnreadableBatchError
from aegis_extract.storage.ingestion_client import IngestionClient
from aegis_platform.errors import TransientError
from aegis_platform.service_client import InternalServiceClient

HEADER = "accountId,counterpartyId,counterpartyName,amount,currency,country,channel,occurredAt,metadata"
LINE = 'acc-{n},cp-1,"Globex, Clearing",1250.50,EUR,DE,WIRE,2026-12-01T10:00:00Z,'
TENANT = "0193a5e2-7c1b-7a3e-9f00-2b5d8e4c1a10"
FILE = "0193a5e2-7c1b-7a3e-9f00-2b5d8e4c1a11"


def csv_file(rows: int, header: str = HEADER) -> bytes:
    return (header + "\r\n" + "".join(LINE.format(n=n) + "\r\n" for n in range(1, rows + 1))).encode()


def rejects(content_type: str, data: bytes) -> Rejection:
    with pytest.raises(UnreadableBatchError) as raised:
        batch.read(content_type, data)
    return raised.value.reason


# --- reading ---------------------------------------------------------------------------------------------------------
def test_fr_txn_02_csv_header_must_match_the_transaction_fields() -> None:
    read = batch.read("text/csv", b"\xef\xbb\xbf" + csv_file(2))
    assert (read.format, len(read.rows)) == ("csv", 2)
    assert read.rows[0] == {
        "accountId": "acc-1",
        "counterpartyId": "cp-1",
        "counterpartyName": "Globex, Clearing",
        "amount": "1250.50",
        "currency": "EUR",
        "country": "DE",
        "channel": "WIRE",
        "occurredAt": "2026-12-01T10:00:00Z",
    }  # the empty optional cell is absent; nothing is converted
    reordered = "occurredAt,channel,country,currency,amount,counterpartyName,counterpartyId,accountId"
    assert batch.read("text/csv", f"{reordered}\n2026-12-01T10:00:00Z,ACH,US,USD,1.00,N,c,a\n".encode()).rows == [
        {
            "occurredAt": "2026-12-01T10:00:00Z",
            "channel": "ACH",
            "country": "US",
            "currency": "USD",
            "amount": "1.00",
            "counterpartyName": "N",
            "counterpartyId": "c",
            "accountId": "a",
        }
    ]
    for header in (
        HEADER.replace("amount,", ""),  # a required field is missing
        HEADER + ",iban",  # an unknown column
        HEADER + ",amount",  # a column twice
        "1,2,3",
    ):
        assert rejects("text/csv", csv_file(1, header)) is Rejection.HEADER_INVALID


def test_fr_txn_02_csv_cells_are_passed_on_as_read() -> None:
    body = (
        HEADER
        + ",idempotencyKey\n"
        + 'a,c,n,1.00,EUR,DE,WIRE,2026-12-01T10:00:00Z,"{""desk"":""fx""}",mine\n'
        + "\n"  # a blank line is not a row
        + "a,c,n,1.00,EUR,DE,WIRE,2026-12-01T10:00:00Z,not json,\n"
        + "a,c,n\n"  # short: the missing fields are absent
        + "a,c,n,1.00,EUR,DE,WIRE,2026-12-01T10:00:00Z,,,surplus,more\n"
        + ",c,n,1.00,EUR,DE,WIRE,2026-12-01T10:00:00Z,[1],\n"
    )
    rows = batch.read("text/csv", body.encode()).rows
    assert len(rows) == 5
    assert (rows[0]["metadata"], rows[0]["idempotencyKey"]) == ({"desk": "fx"}, "mine")
    assert rows[1]["metadata"] == "not json"  # Ingestion rejects the row for it
    assert rows[2] == {"accountId": "a", "counterpartyId": "c", "counterpartyName": "n"}
    assert rows[3][batch.EXTRA_CELLS] == 2
    assert (rows[4]["accountId"], rows[4]["metadata"]) == ("", "[1]")  # an empty required cell stays, to be rejected


def test_fr_txn_02_json_must_be_an_array() -> None:
    rows = [{"accountId": "a", "amount": "1.00"}, "not an object", 7, None]
    read = batch.read("application/json", json.dumps(rows).encode())
    assert (read.format, list(read.rows)) == ("json", rows)  # every element is a row; Ingestion judges it
    for data in (b'{"rows":[]}', b"[1,2", b"\xff\xfe\x00", b'[{"amount":NaN}]', b"[" * 100_000):
        assert rejects("application/json", data) is Rejection.UNREADABLE


def test_fr_txn_02_a_file_that_is_not_a_batch_is_rejected_with_a_stable_reason() -> None:
    assert rejects("application/pdf", b"%PDF-1.7") is Rejection.CONTENT_TYPE_UNSUPPORTED
    assert rejects("text/csv", b"") is Rejection.EMPTY
    assert rejects("text/csv", csv_file(0)) is Rejection.EMPTY
    assert rejects("application/json", b"[]") is Rejection.EMPTY
    assert rejects("text/csv", b"\xff\xfe" + csv_file(1)) is Rejection.UNREADABLE
    assert rejects("text/csv", HEADER.encode() + b'\n"unterminated,c,n\n') is Rejection.UNREADABLE
    assert rejects("text/csv", b"x" * (batch.MAX_BYTES + 1)) is Rejection.TOO_LARGE
    assert [r.value for r in Rejection] == [
        "BATCH_CONTENT_TYPE_UNSUPPORTED",
        "BATCH_TOO_LARGE",
        "BATCH_UNREADABLE",
        "BATCH_HEADER_INVALID",
        "BATCH_EMPTY",
        "BATCH_ROW_LIMIT_EXCEEDED",
    ]


def test_fr_txn_02_more_than_50000_rows_fails_the_file() -> None:
    assert len(batch.read("text/csv", csv_file(batch.MAX_ROWS)).rows) == 50_000
    assert rejects("text/csv", csv_file(batch.MAX_ROWS + 1)) is Rejection.ROW_LIMIT_EXCEEDED
    assert len(batch.read("application/json", json.dumps([{}] * batch.MAX_ROWS).encode()).rows) == 50_000
    too_many = json.dumps([{}] * (batch.MAX_ROWS + 1)).encode()
    assert rejects("application/json", too_many) is Rejection.ROW_LIMIT_EXCEEDED


def test_fr_txn_02_rows_are_numbered_from_one_and_chunked_by_500() -> None:
    read = batch.read("text/csv", csv_file(1201))
    parts = list(batch.chunks(read))
    assert [(start, len(rows)) for start, rows in parts] == [(1, 500), (501, 500), (1001, 201)]
    assert (parts[0][1][0]["accountId"], parts[1][1][0]["accountId"], parts[2][1][-1]["accountId"]) == (
        "acc-1",
        "acc-501",
        "acc-1201",
    )


def test_fr_txn_02_a_row_too_large_to_send_is_withheld_and_reported() -> None:
    rows = [{"accountId": "a"}, {"metadata": {"blob": "x" * batch.MAX_ROW_BYTES}}, {"accountId": "b"}]
    read = batch.read("application/json", json.dumps(rows).encode())
    assert list(read.rows) == [{"accountId": "a"}, None, {"accountId": "b"}]  # the numbering is kept
    from_ingestion = [RowIssue(3, "amount", "required"), RowIssue(2, "", "the row is not an object")]
    assert batch.with_withheld(read, from_ingestion) == [
        RowIssue(2, "", batch.ROW_TOO_LARGE),
        RowIssue(3, "amount", "required"),
    ]


def test_fr_txn_02_row_errors_are_written_without_formulas_and_bounded() -> None:
    written = batch.row_errors_csv(
        [RowIssue(2, "amount", "decimal string > 0 with 2 to 4 decimals"), RowIssue(9, "=cmd", "+" + "x" * 500)]
    ).decode()
    lines = written.split("\n")
    assert lines[0] == "rowNumber,field,issue"
    assert lines[1] == "2,amount,decimal string > 0 with 2 to 4 decimals"
    assert lines[2].startswith("9,'=cmd,'+x")
    assert len(lines[2]) < 320
    assert written.endswith("\n")


# --- the client ------------------------------------------------------------------------------------------------------
def ingestion_client(handler: Any) -> IngestionClient:
    async def token() -> str:
        return "service-token"

    return IngestionClient(
        InternalServiceClient(
            "ingestion", "http://ingestion:8081", timeout_s=1.0, token=token, transport=httpx.MockTransport(handler)
        )
    )


async def test_fr_txn_02_the_client_sends_one_chunk_and_reads_the_verdict() -> None:
    seen: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        errors = [
            {"rowNumber": 502, "field": "currency", "issue": "not in the static FX table"},
            {"rowNumber": 503, "issue": "the row is not an object"},
            "junk",
        ]
        return httpx.Response(
            200, json={"data": {"rowsAccepted": 1, "rowsRejected": 2, "rowErrors": errors}, "meta": {}}
        )

    verdict = await ingestion_client(answer).submit_batch(TENANT, FILE, 501, [{"accountId": "a"}, {}, None])
    assert verdict == ChunkVerdict(
        1, 2, [RowIssue(502, "currency", "not in the static FX table"), RowIssue(503, "", "the row is not an object")]
    )
    assert seen[0].url.path == "/internal/v1/submitTransactionBatch"
    assert seen[0].headers["authorization"] == "Bearer service-token"
    assert json.loads(seen[0].content) == {
        "tenantId": TENANT,
        "fileId": FILE,
        "startRow": 501,
        "rows": [{"accountId": "a"}, {}, None],
    }


async def test_fr_txn_02_the_client_treats_an_answer_without_a_verdict_as_transient() -> None:
    def empty(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"data": {"rowsAccepted": True}, "meta": {}})

    client = ingestion_client(empty)
    with pytest.raises(TransientError):
        await client.submit_batch(TENANT, FILE, 1, [{}])
