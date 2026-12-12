/**
 * The four spends, put to a real ledger.
 *
 * This is the integration half of the spend path, and the proof the panel rests
 * on: it reads a treasury off the chain at `CHAIN_URL` (the local devnet by
 * default), builds each of the four Tier 2 cases as a real transaction, and asks
 * the node's own evaluator about it - `POST /utils/txs/evaluate`, the same call
 * the panel makes. No browser is involved, and nothing is signed or submitted.
 *
 * It skips itself when nothing answers, like the reader's integration test. What
 * it asserts is what the ledger owes: an inside-the-caps spend is accepted with
 * every script's budget; a payment to an address the deployment never listed is
 * refused by a bound; a payment signed below the operator floor is refused by the
 * wallet's own script; and a payment past the epoch cap is put to the ledger as
 * it stands - refused by the ADA cap when the treasury's balance clears it, and
 * accepted (which is the honest answer) while it does not.
 */
import { describe, expect, it } from "vitest";

import { CHAIN_URL } from "@/lib/chain";
import { readDaos, type ChainDao } from "@/lib/dao-read";
import { chargedPeriod } from "@/lib/spend";
import { REBALANCE_LOVELACE, readSpendContext, runCase } from "@/lib/spend-context";

/** Does anything answer at the chain's tip? */
async function chainAnswers(): Promise<boolean> {
  try {
    const res = await fetch(`${CHAIN_URL}/blocks/latest`, { signal: AbortSignal.timeout(2_000) });
    return res.ok;
  } catch {
    return false;
  }
}

const reachable = await chainAnswers();

/**
 * The first treasury whose spend can be built at all: every bound it lists
 * published as a reference script, and an accumulator that names the period a
 * spend is charged to. A deployment whose scripts have since been spent cannot
 * witness them, and the panel says so rather than building one.
 */
async function buildable(): Promise<ChainDao | undefined> {
  for (const dao of await readDaos()) {
    const held = dao.assets.find((a) => a.asset === "ADA");
    if (held === undefined || held.amount <= 40) continue;
    const read = await readSpendContext(dao);
    if (read.ok && chargedPeriod(read.context.bounds) > 0) return dao;
  }
  return undefined;
}

const subject = reachable ? await buildable() : undefined;
const cases = describe.skipIf(!reachable);

cases("the ledger's verdict on the four spends", () => {
  it("finds a treasury with every bound published and a named period", () => {
    expect(
      subject,
      `no DAO at ${CHAIN_URL} has all its bounds published as reference scripts and a charged epoch`,
    ).toBeDefined();
  });

  it.skipIf(subject === undefined)("accepts a rebalance inside the caps, naming every script it ran", async () => {
    const dao = subject;
    if (dao === undefined) return;
    const outcome = await runCase(dao, "allowed");
    expect(outcome.ok, outcome.ok ? "" : outcome.reason).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.verdict.kind).toBe("accepted");
    if (outcome.verdict.kind !== "accepted") return;
    expect(outcome.payout).toBe(REBALANCE_LOVELACE);
    // The wallet's own script and each of the treasury's bounds ran, and the
    // ledger gave a budget for every one of them.
    expect(outcome.verdict.budgets.length).toBe(dao.chain.bounds.length + 1);
    expect(outcome.verdict.budgets.some((b) => b.pointer.startsWith("spend:"))).toBe(true);
    expect(outcome.verdict.budgets.every((b) => b.memory > 0 && b.steps > 0)).toBe(true);
  });

  it.skipIf(subject === undefined)("refuses a payment to an address the deployment never listed", async () => {
    const dao = subject;
    if (dao === undefined) return;
    const outcome = await runCase(dao, "unapproved");
    expect(outcome.ok, outcome.ok ? "" : outcome.reason).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.verdict.kind).toBe("refused");
    if (outcome.verdict.kind !== "refused") return;
    // A bound refuses this, not the wallet: the payout is the only thing wrong
    // with it, and the wallet's script has nothing to say about the recipient.
    expect(outcome.verdict.failures.length).toBeGreaterThan(0);
    expect(outcome.verdict.failures.every((f) => f.pointer.startsWith("withdraw:"))).toBe(true);
  });

  it.skipIf(subject === undefined)("refuses a payment signed below the operator floor", async () => {
    const dao = subject;
    if (dao === undefined) return;
    const outcome = await runCase(dao, "below-floor");
    expect(outcome.ok, outcome.ok ? "" : outcome.reason).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.signers).toBe(1);
    expect(outcome.verdict.kind).toBe("refused");
    if (outcome.verdict.kind !== "refused") return;
    expect(outcome.verdict.failures.some((f) => f.pointer.startsWith("spend:"))).toBe(true);
  });

  it.skipIf(subject === undefined)("puts a payment past the epoch cap to the ledger as it stands", async () => {
    const dao = subject;
    if (dao === undefined) return;
    const outcome = await runCase(dao, "over-cap");
    expect(outcome.ok, outcome.ok ? "" : outcome.reason).toBe(true);
    if (!outcome.ok) return;

    // The amount is everything the wallet can move, so whether this is refused
    // is the treasury's own balance against its cap. The ledger says which; when
    // it refuses, the script that refuses it is the ADA epoch cap.
    expect(outcome.verdict.kind).not.toBe("unreachable");
    expect(outcome.payout).toBeGreaterThan(0n);
    if (outcome.verdict.kind === "refused" && outcome.verdict.failures.length > 0) {
      expect(outcome.verdict.failures.map((f) => f.script).some((name) => /ada/i.test(name))).toBe(true);
    }
  });
});
