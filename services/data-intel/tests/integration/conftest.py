"""Real PostgreSQL for data-intel (PROJECT.md §12: no mocks): the py-platform session fixtures, which migrate every
schema with the real migrate image and connect as svc_analytics."""

import sys
from pathlib import Path

_TESTS = Path(__file__).resolve().parents[1]
_PLATFORM = Path(__file__).resolve().parents[4] / "packages" / "py-platform"
for p in (_TESTS, _PLATFORM):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

from tests.integration.conftest import network, pool, postgres_conninfo  # noqa: E402

__all__ = ["network", "pool", "postgres_conninfo"]
