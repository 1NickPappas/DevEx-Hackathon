/**
 * The create flow's progress, step by step.
 *
 * `DeployProgress` renders the ordered steps the deployment goes through, each
 * with what it is doing, where it stands, and the explorer link for the
 * transaction it submitted — the link appears the moment the flow's own
 * transaction id does, never at the end. The flow's raw log stays available below
 * it, so the panel never paraphrases away what the flow actually said.
 */
import { AlertTriangle, CircleCheck, CircleDashed, ExternalLink, Loader2 } from "lucide-react";

import { elapsed, FlowWaitNote } from "@/components/flow-progress";
import { PREPROD_EXPLORER } from "@/lib/chain";
import {
  deploySteps,
  type DeployEvent,
  type DeployStatus,
  type DeployStep,
  type DeployStepState,
} from "@/lib/deploy-steps";
import { cn } from "@/lib/utils";

const stateIcon: Record<DeployStepState, typeof CircleDashed> = {
  waiting: CircleDashed,
  running: Loader2,
  done: CircleCheck,
  failed: AlertTriangle,
};

const stateText: Record<DeployStepState, string> = {
  waiting: "text-muted-foreground",
  running: "text-foreground",
  done: "text-emerald-700",
  failed: "text-rose-700",
};

/** One transaction a step submitted, linked to the explorer. */
function StepTxLink({ txId }: { txId: string }) {
  return (
    <a
      href={`${PREPROD_EXPLORER}${txId}`}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 font-mono text-[11px] break-all hover:underline"
    >
      tx {txId.length > 16 ? `${txId.slice(0, 10)}…${txId.slice(-6)}` : txId}
      <ExternalLink className="size-3" />
    </a>
  );
}

function StepRow({ step }: { step: DeployStep }) {
  const Icon = stateIcon[step.state];
  return (
    <li className="flex items-start gap-2">
      <Icon
        className={cn(
          "mt-0.5 size-3.5 shrink-0",
          stateText[step.state],
          step.state === "running" && "animate-spin",
        )}
        aria-hidden
      />
      <div className="flex flex-col gap-0.5">
        <span className={step.state === "waiting" ? "text-muted-foreground" : undefined}>
          {step.bullet}
        </span>
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span
            className={cn("text-[10px] font-medium tracking-wide uppercase", stateText[step.state])}
          >
            {step.state}
          </span>
          {step.txIds.map((txId) => (
            <StepTxLink key={txId} txId={txId} />
          ))}
        </span>
      </div>
    </li>
  );
}

export function DeployProgress({
  events,
  startedAt,
  now,
  status,
}: {
  /** Every line the flow wrote and every transaction it submitted, in order. */
  events: readonly DeployEvent[];
  /** When the deployment started, for the elapsed line. */
  startedAt: number;
  /** The ticking clock the panel keeps while the deployment is in flight. */
  now: number;
  status: DeployStatus;
}) {
  const steps = deploySteps(events, status);
  const lines = events.filter((event) => event.kind === "line").map((event) => event.line);

  return (
    <div className="flex flex-col gap-2 rounded-md border bg-muted/30 p-3 text-xs">
      <span className="flex items-center gap-1.5 font-medium">
        {status === "pending" ? (
          <>
            <Loader2 className="size-3.5 shrink-0 animate-spin" />
            Working — {elapsed(now - startedAt)} elapsed. Nothing is shown as done until its
            transaction id arrives.
          </>
        ) : status === "created" ? (
          <>
            <CircleCheck className="size-3.5 shrink-0 text-emerald-700" />
            The flow finished — every step above carries the transaction it submitted.
          </>
        ) : (
          <>
            <AlertTriangle className="size-3.5 shrink-0 text-rose-700" />
            The flow stopped — the step marked failed is where it did.
          </>
        )}
      </span>
      <FlowWaitNote />
      <ol className="flex flex-col gap-2 border-t pt-2">
        {steps.map((step) => (
          <StepRow key={step.id} step={step} />
        ))}
      </ol>
      {lines.length > 0 ? (
        <details className="text-muted-foreground">
          <summary className="cursor-pointer">The flow's own log</summary>
          <pre className="mt-1 max-h-40 overflow-auto rounded border bg-background/60 p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap">
            {lines.join("\n")}
          </pre>
        </details>
      ) : null}
    </div>
  );
}
