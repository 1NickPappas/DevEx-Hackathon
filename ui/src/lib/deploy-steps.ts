/**
 * The deployment's ordered steps, and how the flow's own progress maps onto them.
 *
 * `deployTreasury` narrates itself with `log` lines and returns every transaction
 * id only when the whole deployment returns; it has no step protocol. So the step
 * list is stated here, and the flow's lines are used only to move the pointer from
 * one step to the next. Every transaction the wallet submits is attached to the
 * step that is running when it is submitted — which is what lets a step's explorer
 * link appear the moment its transaction id does, rather than at the end.
 *
 * The markers are the flow's own lines (`off-chain/src/flows/deploy.ts`). A line
 * the flow stops writing costs that step its boundary, never a link: the
 * transaction still lands on whichever step was running.
 */

/** One thing the flow did: a progress line, or a transaction it submitted. */
export type DeployEvent = { kind: "line"; line: string } | { kind: "tx"; txId: string };

/** Where a step stands. */
export type DeployStepState = "waiting" | "running" | "done" | "failed";

export type DeployStep = {
  id: string;
  /** What this step is doing, in plain words. */
  bullet: string;
  state: DeployStepState;
  /** Every transaction this step submitted, in the order it submitted them. */
  txIds: string[];
};

/** How the whole deployment ended, as far as the step list is concerned. */
export type DeployStatus = "pending" | "created" | "failed";

/** A step, and the flow line that begins it. `null` is the step that starts first. */
type StepSpec = { id: string; bullet: string; marker: RegExp | null };

const DEPLOY_STEPS: readonly StepSpec[] = [
  {
    id: "prepare",
    bullet:
      "Prepare the deploying wallet — top it up, or split its largest UTxO, so it can park one UTxO per script.",
    marker: null,
  },
  {
    id: "dao",
    bullet:
      "Launch the DAO this treasury answers to (its stake, proposal and vote validators), and register its delegation effect.",
    marker: /one-shot seeds, chosen/,
  },
  {
    id: "operators",
    bullet: "Launch the wallet's operator set — who must sign, and how many of them.",
    marker: /DAO settings at /,
  },
  {
    id: "fees",
    bullet: "Launch the fee-terms instance — the service fee, and the delay a change must wait.",
    marker: /wallet config \(M-of-N, governed\) at/,
  },
  {
    id: "bounds",
    bullet: "Publish each spending bound as a reference script the wallet names.",
    marker: /Publishing \d+ reference script/,
  },
  {
    id: "mint",
    bullet: "Mint the treasury NFT, registering every bound by reference.",
    marker: /Minting the wallet with \d+ bounds/,
  },
  {
    id: "stake-registry",
    bullet: "Register the treasury's own stake credential, and launch the upgrade registry.",
    marker: /wallet script published/,
  },
];

/**
 * Fold the flow's events into the step list. Pure, so the panel re-derives it from
 * the events it kept and holds no step state of its own.
 */
export function deploySteps(events: readonly DeployEvent[], status: DeployStatus): DeployStep[] {
  const steps: DeployStep[] = DEPLOY_STEPS.map((spec) => ({
    id: spec.id,
    bullet: spec.bullet,
    state: "waiting",
    txIds: [],
  }));
  let current = 0;
  steps[0]!.state = "running";

  const advanceTo = (index: number) => {
    for (let k = current; k < index; k += 1) steps[k]!.state = "done";
    current = index;
    steps[index]!.state = "running";
  };

  for (const event of events) {
    if (event.kind === "tx") {
      steps[current]!.txIds.push(event.txId);
      continue;
    }
    // Forward only: a marker for a step already passed never moves the pointer back.
    for (let i = current + 1; i < DEPLOY_STEPS.length; i += 1) {
      const marker = DEPLOY_STEPS[i]!.marker;
      if (marker !== null && marker.test(event.line)) {
        advanceTo(i);
        break;
      }
    }
  }

  if (status === "created") {
    for (const step of steps) step.state = "done";
  } else if (status === "failed") {
    steps[current]!.state = "failed";
  }
  return steps;
}
