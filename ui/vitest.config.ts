import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

/**
 * The UI's tests. Deliberately not `vite.config.ts`: the components are not
 * under test, so the React, MDX, Tailwind and Node-polyfill plugins stay out of
 * the way. What the tests need is the `@/…` alias the sources import through,
 * and a Node environment (MeshJS's datum decoder runs natively there).
 */
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // One devnet read is a handful of HTTP calls; a cold one is seconds, not
    // minutes. The unit tests never touch the network.
    testTimeout: 30_000,
  },
});
