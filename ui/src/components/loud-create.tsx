/**
 * The one thing a first-time visitor should do next: create a DAO.
 *
 * It is drawn with an accent colour and a pulsing halo rather than a tint, and it
 * keeps pulsing until a DAO exists — the point is that it cannot be missed. Both
 * the modal's call to action and the nav's use this, and the list's highlight for
 * the treasury just created uses the same accent.
 */
import { Sparkles } from "lucide-react";
import { Link } from "react-router-dom";

import { useCreatedTreasuries } from "@/lib/created-treasuries";
import { cn } from "@/lib/utils";

/** The expanding halo, positioned behind a `relative` parent. */
export function LoudPulse({ className }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-0 animate-ping rounded-md bg-amber-400 opacity-60",
        className,
      )}
    />
  );
}

/** A pulsing accent ring + glow, positioned behind a `relative` parent. */
export function LoudRing({ className }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-0 animate-pulse rounded-lg ring-2 ring-amber-400 shadow-[0_0_30px_rgba(245,158,11,0.55)]",
        className,
      )}
    />
  );
}

/**
 * Whether the loud create affordance should still be drawing the eye: nothing has
 * been created in this session yet. It reads the same session store the DAO list
 * marks its rows from, so it stops the moment a deployment records one.
 */
export function useNeedsCreate(): boolean {
  return useCreatedTreasuries().length === 0;
}

export function LoudCreateLink({ onClick }: { onClick?: () => void }) {
  return (
    <Link
      to="/dao/new"
      onClick={onClick}
      className="relative inline-flex items-center gap-2 rounded-md bg-amber-500 px-3 py-2 text-sm font-semibold text-white shadow-lg ring-2 ring-amber-400 hover:bg-amber-600"
    >
      <LoudPulse />
      <Sparkles className="relative size-4" />
      <span className="relative">Create a DAO</span>
    </Link>
  );
}
