import type { ReactNode } from "react";

import { TopNav } from "@/components/top-nav";

/** A page: its own header, the shared nav, then the main column. */
export function Shell({ header, children }: { header: ReactNode; children: ReactNode }) {
  return (
    <div className="min-h-dvh bg-background">
      {header}
      <TopNav />
      <main className="mx-auto max-w-[1400px] px-6 py-6">{children}</main>
    </div>
  );
}
