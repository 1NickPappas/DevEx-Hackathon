import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // The `@/…` alias is what the shadcn components import. Vite resolves a
  // root-relative target, so no `node:path` import (and no @types/node) is needed.
  resolve: { alias: { "@": "/src" } },
  server: { port: 5173 },
});
