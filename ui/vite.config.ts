import { defineConfig } from "vite";
import mdx from "@mdx-js/rollup";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

export default defineConfig({
  // `mdx` compiles `.mdx` before any JSX transform, so it must run ahead of the
  // react plugin (`enforce: "pre"`).
  plugins: [
    { enforce: "pre", ...mdx() },
    react(),
    tailwindcss(),
    // MeshJS (`@meshsdk/core`) is written for Node: it imports `crypto`
    // (`pbkdf2Sync`, for the BIP-39 mnemonic path), `stream`/`events` (via
    // `cbor`) and touches the `global`/`Buffer`/`process` globals. The browser
    // has none of those, so without these shims the lazy wallet chunk dies on
    // `ReferenceError: global is not defined`. The shims are injected only into
    // the modules that use them — the mock pages pay nothing.
    nodePolyfills({ globals: { Buffer: true, global: true, process: true } }),
  ],
  // The `@/…` alias is what the shadcn components import. Vite resolves a
  // root-relative target, so no `node:path` import (and no @types/node) is needed.
  resolve: { alias: { "@": "/src" } },
  server: { port: 5173 },
});
