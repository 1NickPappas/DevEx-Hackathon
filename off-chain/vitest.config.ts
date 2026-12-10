import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Every flow spends from the same faucet account on the same devnet, so
    // concurrent files produce fake UTxO-contention failures. Run sequentially
    // by construction, in declaration order.
    fileParallelism: false,
    poolOptions: { threads: { singleThread: true } },
    sequence: { concurrent: false, shuffle: false },
    testTimeout: 600_000,
    hookTimeout: 600_000,
    include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
    // Turns "indexer URL configured but nothing answers" into every devnet
    // test's skip path before a test module can block on the dead endpoint.
    setupFiles: ["tests/helpers/setup.ts"],
  },
});
