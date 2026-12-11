import { defineConfig } from "vite";
import mdx from "@mdx-js/rollup";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  // `mdx` compiles `.mdx` before any JSX transform, so it must run ahead of the
  // react plugin (`enforce: "pre"`).
  plugins: [{ enforce: "pre", ...mdx() }, react(), tailwindcss()],
  // The `@/…` alias is what the shadcn components import. Vite resolves a
  // root-relative target, so no `node:path` import (and no @types/node) is needed.
  resolve: { alias: { "@": "/src" } },
  server: { port: 5173 },
});
