import { defineConfig } from "vite";
import mdx from "@mdx-js/rollup";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// The published site's write path is the flows in `off-chain/src/flows/`, which
// are imported from source. Every bare specifier they reach has to resolve to
// *this* package's node_modules: the published build installs `ui/` alone, so a
// walk up from `off-chain/` finds nothing in CI, and a build that did find
// `off-chain/node_modules` would bundle a second copy of MeshJS and defeat the
// polyfills below. `tsconfig.json`'s `paths` mirror the three packages for `tsc`;
// the two must stay in lockstep. `new URL(...).pathname` keeps this file free of
// a `node:path` import.
const nodeModules = new URL("./node_modules/", import.meta.url).pathname;
const flowPackages = ["@contracts-library/meshjs", "@meshsdk/core", "@meshsdk/core-cst"];
// `Buffer` used *outside* `ui/` (the flows do) is rewritten by the polyfill plugin
// to this bare specifier, which then has to resolve from here too. `$1` is the
// shim's own name.
const POLYFILL_SHIM = /^vite-plugin-node-polyfills\/shims\/(buffer|global|process)$/;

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
  resolve: {
    alias: [
      { find: "@", replacement: "/src" },
      ...flowPackages.map((name) => ({ find: name, replacement: `${nodeModules}${name}` })),
      {
        find: POLYFILL_SHIM,
        replacement: `${nodeModules}vite-plugin-node-polyfills/shims/$1/dist/index.js`,
      },
    ],
  },
  // The dev server serves `off-chain/src/flows/` from outside `ui/`, so the repo
  // root has to be inside `server.fs.allow` (the default stops at the workspace
  // root, which is `ui/`).
  server: { port: 5173, fs: { allow: [new URL("../", import.meta.url).pathname] } },
});
