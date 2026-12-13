/// <reference types="vite/client" />

// The devnet connection seam (`src/lib/devnet.ts`) is overridable from the shell,
// e.g. `VITE_INDEXER_URL=http://127.0.0.1:9/api/v1/ npm run dev` for a failure test.
interface ImportMetaEnv {
  readonly VITE_INDEXER_URL?: string;
  readonly VITE_YACI_ADMIN_URL?: string;
  readonly VITE_DEVNET_MNEMONIC?: string;
  // The deployment service (`src/lib/deploy-service.ts`) — the local service that
  // builds and submits a treasury. Its `just` recipe starts it on port 8787.
  // Opt-in and local-devnet-only: unset, no request is made to it at all and the
  // site runs the wallet-driven path instead.
  readonly VITE_DEPLOY_URL?: string;
}

// A `.mdx` file compiles to one React component (see `@mdx-js/rollup` in
// `vite.config.ts`). The guide imports them directly, so `tsc` needs the shape.
declare module "*.mdx" {
  import type { ComponentType } from "react";
  const MDXContent: ComponentType;
  export default MDXContent;
}
