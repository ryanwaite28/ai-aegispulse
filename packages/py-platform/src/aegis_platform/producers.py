"""Broker-authenticated producers (ADR-0018, PROJECT.md §5.7.3/§6.5): the same rule as the TS and Java kits, read
from the topology contract's ``principals``.

- Publishers stamp AMQP ``user_id`` with their connection user; RabbitMQ rejects a ``user_id`` that is not the
  authenticated user (no runtime has the impersonator tag).
- The effective producer is ``user_id``, unless the consumer itself (its own retry) or a replaying principal
  republished the message and it carries ``x-aegis-producer``: then it is that header, which every republisher
  overwrites with the producer it verified. Without the header the sender is the producer.
- Names compare by base principal (``svc_cases-dev`` → ``svc_cases``).
"""

import json
import re
from dataclasses import dataclass
from functools import cache
from importlib import resources
from urllib.parse import unquote, urlsplit

PRODUCER_HEADER = "x-aegis-producer"
_BASE = re.compile(r"^(svc_[a-z_]+)(-[a-z0-9]+)?$")


@dataclass(frozen=True, slots=True)
class ProducerPolicy:
    allowed: dict[str, frozenset[str]]
    replayers: frozenset[str]

    def effective_producer(self, self_user: str, user_id: str | None, header: object) -> str:
        """The principal a delivery is attributable to, or "" when it carries no broker identity."""
        if not user_id:
            return ""
        sender = base_principal(user_id)
        carrier = sender == base_principal(self_user) or sender in self.replayers
        origin = header.decode("utf-8", "replace") if isinstance(header, bytes) else header
        return base_principal(origin) if carrier and isinstance(origin, str) and origin else sender

    def is_allowed(self, producer: str, event_type: str) -> bool:
        return bool(producer) and producer in self.allowed.get(event_type, frozenset())

    def producers_of(self, event_type: str) -> frozenset[str]:
        return self.allowed.get(event_type, frozenset())


EVENT_EXCHANGES = frozenset(
    {"aegispulse.ingress", "aegispulse.enrichment", "aegispulse.domain", "aegispulse.intelligence"}
)


def routing_matches(exchange: str | None, routing_key: str | None, event_type: str) -> bool:
    """Routing key = eventType for deliveries straight from an event exchange (§6.7, security review L-2)."""
    return exchange not in EVENT_EXCHANGES or routing_key == event_type


def base_principal(user: str) -> str:
    """``svc_cases-dev`` → ``svc_cases``; any other name is returned unchanged."""
    m = _BASE.match(user)
    return m.group(1) if m else user


def policy_from_principals(principals: list[dict[str, object]]) -> ProducerPolicy:
    allowed: dict[str, set[str]] = {}
    replayers: set[str] = set()
    for p in principals:
        name = str(p["name"])
        if p.get("replays") is True:
            replayers.add(name)
        publishes = p.get("publishes")
        for route in publishes if isinstance(publishes, list) else []:
            for key in route.get("routingKeys", []) if isinstance(route, dict) else []:
                allowed.setdefault(str(key), set()).add(name)
    return ProducerPolicy({k: frozenset(v) for k, v in allowed.items()}, frozenset(replayers))


@cache
def contract_producer_policy() -> ProducerPolicy:
    """The policy from the topology contract packaged with aegis_contracts."""
    raw = resources.files("aegis_contracts").joinpath("resources/aegispulse.topology.json").read_text("utf-8")
    principals = json.loads(raw)["principals"]
    return policy_from_principals(principals if isinstance(principals, list) else [])


def connection_user(url: str) -> str:
    """The broker user of an AMQP URL (URL-decoded): the ``user_id`` this client stamps and is verified as."""
    return unquote(urlsplit(url).username or "")
