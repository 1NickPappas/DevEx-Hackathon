/**
 * A flow call in flight: what it has said, and for how long.
 *
 * The flows are slow by design — on preprod a poll round is ten to twenty minutes
 * of waiting for blocks, and a deployment longer — and none of that is a failure.
 * So a running step is rendered as progress rather than as a hung button: the
 * flow's own `log` lines as they arrive, the elapsed time, and an explicit
 * statement that nothing has timed out. Shared by the two places a flow runs: the
 * treasury page's wallet panel and the create page's deployment card.
 */
import { Loader2 } from "lucide-react";

/** How long a step has been running: `40s`, `12m 05s`. */
export function elapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  return minutes === 0 ? `${total}s` : `${minutes}m ${String(total % 60).padStart(2, "0")}s`;
}

/**
 * The honest wait, shared by both progress panels: it is the chain that is slow,
 * and nothing here times out while it is.
 */
export function FlowWaitNote() {
  return (
    <p className="text-muted-foreground">
      On preprod each transaction waits for its own block and the index can lag behind it, so this
      can take tens of minutes. It is not timed out: the step runs until the chain answers.
    </p>
  );
}

export function FlowProgress({
  startedAt,
  lines,
  now,
}: {
  /** When the flow call started, for the elapsed line. */
  startedAt: number;
  /** Every line the flow has written, in order. */
  lines: string[];
  /** The ticking clock the panel keeps while a call is in flight. */
  now: number;
}) {
  return (
    <div className="flex flex-col gap-1.5 rounded-md border bg-muted/30 p-2 text-xs">
      <span className="flex items-center gap-1.5 font-medium">
        <Loader2 className="size-3.5 shrink-0 animate-spin" />
        Working — {elapsed(now - startedAt)} elapsed. Nothing is shown as done until the flow returns
        a transaction id.
      </span>
      <FlowWaitNote />
      {lines.length > 0 ? (
        <pre className="max-h-40 overflow-auto rounded border bg-background/60 p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap">
          {lines.join("\n")}
        </pre>
      ) : (
        <p className="text-muted-foreground">Waiting for the flow's first line…</p>
      )}
    </div>
  );
}
