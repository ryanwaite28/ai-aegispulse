"""ADR-0018: the same producer rule as the TS and Java kits."""

from aegis_platform.producers import (
    base_principal,
    connection_user,
    contract_producer_policy,
    policy_from_principals,
    routing_matches,
)

POLICY = policy_from_principals(
    [
        {
            "name": "svc_registry",
            "queuePrefix": None,
            "publishes": [{"exchange": "x", "routingKeys": ["registry.user.changed"]}],
        },
        {"name": "svc_cases", "queuePrefix": "cases", "publishes": [{"exchange": "x", "routingKeys": ["case.opened"]}]},
        {"name": "svc_events", "queuePrefix": "events", "replays": True, "publishes": []},
    ]
)


def test_base_principal_and_connection_user() -> None:
    assert base_principal("svc_cases-dev") == "svc_cases"
    assert base_principal("svc_data_intel") == "svc_data_intel"
    assert base_principal("guest") == "guest"
    assert connection_user("amqp://svc_cases-dev:p%40ss@rabbitmq:5672/aegispulse-dev") == "svc_cases-dev"


def test_original_deliveries_use_user_id_and_ignore_the_header() -> None:
    assert POLICY.effective_producer("svc_cases", "svc_registry", "svc_events") == "svc_registry"
    assert POLICY.effective_producer("svc_cases", "svc_files", b"svc_registry") == "svc_files"


def test_header_trusted_only_from_self_or_a_replayer() -> None:
    assert POLICY.effective_producer("svc_cases", "svc_cases", b"svc_registry") == "svc_registry"
    assert POLICY.effective_producer("svc_cases-dev", "svc_cases-dev", "svc_registry-dev") == "svc_registry"
    assert POLICY.effective_producer("svc_cases", "svc_events", "svc_registry", "dl-1") == "svc_registry"
    # M-1: the replayer vouching for someone else without naming the dead letter is nobody.
    assert POLICY.effective_producer("svc_cases", "svc_events", "svc_registry") == ""
    assert POLICY.effective_producer("svc_cases", "svc_cases", None) == "svc_cases"


def test_no_user_id_is_no_producer_and_only_contract_producers_are_allowed() -> None:
    assert POLICY.effective_producer("svc_cases", None, "svc_registry") == ""
    assert not POLICY.is_allowed("", "registry.user.changed")
    assert POLICY.is_allowed("svc_registry", "registry.user.changed")
    assert not POLICY.is_allowed("svc_cases", "registry.user.changed")


def test_loads_the_real_contract() -> None:
    real = contract_producer_policy()
    assert real.producers_of("txn.submitted") == frozenset({"svc_ingestion"})
    assert real.producers_of("registry.user.changed") == frozenset({"svc_registry"})
    assert real.replayers == frozenset({"svc_events"})


def test_routing_key_must_equal_event_type_on_event_exchanges() -> None:
    assert routing_matches("aegispulse.domain", "registry.user.changed", "registry.user.changed")
    assert not routing_matches("aegispulse.intelligence", "ops.audit.file_deleted", "doc.file.ready")
    assert routing_matches("", "intel.facts.q", "classification.finalized")  # TTL dead-letter back
