// CPU pacing for background work that shares a process with a request API (FR-FILE-05 / FR-FILE-13).
// Validating a large file is one long streaming pass. On a CPU-limited pod it used the whole CPU quota, and every
// request to the service (status polls, probes) waited 1–3 s behind it (dev, pipeline 163). The pacer makes the
// pass rest for as much time as the process has just spent on CPU: requests get a turn every few tens of
// milliseconds, and the pass uses at most about half of one core.

export interface PacerClock {
  /** CPU time used by the process so far, in milliseconds (user + system). */
  cpuMs(): number;
  sleep(ms: number): Promise<void>;
}

export interface PacerOptions {
  /** CPU time of one work slice before a rest. */
  readonly sliceMs: number;
  /** Upper bound for one rest, so a burst from elsewhere in the process cannot stall the pass. */
  readonly maxRestMs: number;
}

export const DEFAULT_PACER: PacerOptions = { sliceMs: 20, maxRestMs: 100 };

/**
 * Returns `pace()`, to be awaited between units of work (one chunk). It resolves at once until the process has used
 * `sliceMs` of CPU since the last rest, then sleeps for that same amount (capped at `maxRestMs`).
 * Time spent waiting on I/O is not CPU time, so a pass that is already slowed by its peer is not slowed further.
 */
export function createPacer(clock: PacerClock, options: PacerOptions = DEFAULT_PACER): () => Promise<void> {
  let mark: number | undefined;
  return async () => {
    const now = clock.cpuMs();
    if (mark === undefined) {
      mark = now;
      return;
    }
    const used = now - mark;
    if (used < options.sliceMs) return;
    await clock.sleep(Math.min(used, options.maxRestMs));
    mark = clock.cpuMs();
  };
}
