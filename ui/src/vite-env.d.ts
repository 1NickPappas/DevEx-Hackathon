/// <reference types="vite/client" />

// A `.mdx` file compiles to one React component (see `@mdx-js/rollup` in
// `vite.config.ts`). The guide imports them directly, so `tsc` needs the shape.
declare module "*.mdx" {
  import type { ComponentType } from "react";
  const MDXContent: ComponentType;
  export default MDXContent;
}
