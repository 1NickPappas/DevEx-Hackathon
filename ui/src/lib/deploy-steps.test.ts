/**
 * The deployment's step fold.
 *
 * The panel depends on two things here: a transaction is attributed to the step
 * that was running when it was submitted (so a step's explorer link appears as
 * soon as its transaction id does, never at the end), and a flow line that the
 * flow writes *after* its transaction still moves the pointer forward — which is
 * how the DAO launch and the wallet config are separated.
 */
import { describe, expect, it } from "vitest";

import { deploySteps, type DeployEvent } from "@/lib/deploy-steps";

const line = (line: string): DeployEvent => ({ kind: "line", line });
const tx = (txId: string): DeployEvent => ({ kind: "tx", txId });

describe("deploySteps", () => {
  it("attaches each transaction to the step that was running when it landed", () => {
    const steps = deploySteps(
      [
        tx("split"),
        line("  one-shot seeds, chosen from one chain read"),
        tx("dao"),
        tx("delegation-effect"),
        line("  DAO settings at addr1settings; delegation effect abc"),
        tx("config"),
        line("  wallet config (M-of-N, governed) at addr1config"),
        tx("fees"),
        line("\nPublishing 6 reference scripts ..."),
        tx("publish"),
        line("\nMinting the wallet with 6 bounds ..."),
        tx("mint"),
        line("  wallet script published - 5930 bytes"),
        tx("stake"),
        tx("registry"),
      ],
      "created",
    );

    expect(steps.map((step) => [step.id, step.txIds, step.state])).toEqual([
      ["prepare", ["split"], "done"],
      ["dao", ["dao", "delegation-effect"], "done"],
      ["operators", ["config"], "done"],
      ["fees", ["fees"], "done"],
      ["bounds", ["publish"], "done"],
      ["mint", ["mint"], "done"],
      ["stake-registry", ["stake", "registry"], "done"],
    ]);
  });

  it("never moves the pointer backwards on a line it has already passed", () => {
    const steps = deploySteps([line("  wallet config (M-of-N, governed) at addr1config")], "pending");
    expect(steps.find((step) => step.id === "fees")!.state).toBe("running");
    expect(steps.find((step) => step.id === "mint")!.state).toBe("waiting");
  });

  it("marks the running step failed, and leaves the rest waiting", () => {
    const steps = deploySteps(
      [line("  one-shot seeds, chosen"), tx("dao"), line("  DAO settings at addr1")],
      "failed",
    );
    expect(steps.find((step) => step.id === "operators")!.state).toBe("failed");
    expect(steps.find((step) => step.id === "mint")!.state).toBe("waiting");
  });

  it("carries a step's own bullet, so the panel never paraphrases the flow", () => {
    const steps = deploySteps([], "pending");
    expect(steps[0]!.state).toBe("running");
    for (const step of steps) expect(step.bullet.length).toBeGreaterThan(20);
  });
});
