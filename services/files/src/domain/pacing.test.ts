// FR-FILE-05 / FR-FILE-13: the validation pass rests for as much CPU time as it uses, so the request API keeps
// its share of a CPU-limited pod.
import { describe, expect, it } from "vitest";
import { createPacer } from "./pacing.js";

function fakeClock(): { cpu: number; sleeps: number[]; cpuMs: () => number; sleep: (ms: number) => Promise<void> } {
  const clock = {
    cpu: 0,
    sleeps: [] as number[],
    cpuMs: () => clock.cpu,
    sleep: (ms: number) => {
      clock.sleeps.push(ms);
      return Promise.resolve();
    },
  };
  return clock;
}

describe("createPacer (FR-FILE-05, FR-FILE-13)", () => {
  it("does not rest before a slice of CPU time is used", async () => {
    const clock = fakeClock();
    const pace = createPacer(clock, { sliceMs: 20, maxRestMs: 100 });
    await pace(); // sets the mark
    clock.cpu = 19;
    await pace();
    expect(clock.sleeps).toEqual([]);
  });

  it("rests for the CPU time just used, then starts a new slice", async () => {
    const clock = fakeClock();
    const pace = createPacer(clock, { sliceMs: 20, maxRestMs: 100 });
    await pace();
    clock.cpu = 25;
    await pace();
    expect(clock.sleeps).toEqual([25]);
    clock.cpu = 40; // 15 ms since the rest: still inside the new slice
    await pace();
    expect(clock.sleeps).toEqual([25]);
    clock.cpu = 47;
    await pace();
    expect(clock.sleeps).toEqual([25, 22]);
  });

  it("caps one rest, so CPU used elsewhere in the process cannot stall the pass", async () => {
    const clock = fakeClock();
    const pace = createPacer(clock, { sliceMs: 20, maxRestMs: 100 });
    await pace();
    clock.cpu = 5_000;
    await pace();
    expect(clock.sleeps).toEqual([100]);
  });

  it("time spent waiting (no CPU used) never causes a rest", async () => {
    const clock = fakeClock();
    const pace = createPacer(clock, { sliceMs: 20, maxRestMs: 100 });
    for (let i = 0; i < 1_000; i++) await pace();
    expect(clock.sleeps).toEqual([]);
  });
});
