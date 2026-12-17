// Chaos scenarios (PROJECT.md §11 Phase 18): one file at a time (each injects faults into the shared local stack).
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["chaos/**/*.chaos.test.ts"],
    fileParallelism: false,
    setupFiles: ["e2e/support/setup.ts"],
    testTimeout: 600_000,
    hookTimeout: 120_000,
  },
});
