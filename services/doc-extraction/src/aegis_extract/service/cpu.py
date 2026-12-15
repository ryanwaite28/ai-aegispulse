"""CPU-bound domain work out of the event loop's process (FR-DOC-05, NFR-11 probes).

The rule scans and text preparation read up to 8 MiB with regular expressions. A regex call holds the GIL for its whole
length, so a thread does not free the loop: on the CI runner one scan stalled it 7.8 s (pipeline 213), and on dev a
stalled loop failed the liveness probe and the pod was killed (pipeline 212). The work runs in one worker process
instead (spawned, never forked from the threaded server); the loop only waits for the answer.
"""

import asyncio
import multiprocessing
from collections.abc import Callable
from concurrent.futures import ProcessPoolExecutor
from typing import Protocol


class CpuPort(Protocol):
    async def run[*Ts, R](self, fn: Callable[[*Ts], R], *args: *Ts) -> R: ...


class ThreadCpu:
    """In-process fallback (tests that do not measure the loop): the work runs in a thread."""

    async def run[*Ts, R](self, fn: Callable[[*Ts], R], *args: *Ts) -> R:
        return await asyncio.to_thread(fn, *args)


class ProcessCpu:
    """One worker process; `fn` and its arguments must be picklable (module-level functions, plain data)."""

    def __init__(self, workers: int = 1) -> None:
        self._pool = ProcessPoolExecutor(max_workers=workers, mp_context=multiprocessing.get_context("spawn"))

    async def run[*Ts, R](self, fn: Callable[[*Ts], R], *args: *Ts) -> R:
        return await asyncio.get_running_loop().run_in_executor(self._pool, fn, *args)

    async def close(self) -> None:
        await asyncio.to_thread(self._pool.shutdown, True, cancel_futures=True)
