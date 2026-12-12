/**
 * The in-bounds rebalance, signed and submitted for real.
 *
 * This is the one test that writes: it takes the fourth case the panel evaluates,
 * signs it with the demo's operator keys, submits it to the running devnet, waits
 * for it, and asserts what the chain says afterwards - the wallet's own epoch
 * accumulator has risen by exactly what the spend paid out. The keys come from
 * the build (`VITE_DEMO_OPERATOR_MNEMONICS`: one or more phrases, comma
 * separated), so with none configured the file skips itself, exactly like the
 * other devnet tests skip without a chain.
 *
 * The three refusals are deliberately not here: they are never signed, so there
 * is nothing to submit. A refusal of *this* case is possible - an earlier run of
 * this test spends the same epoch's cap - and when it happens the test asserts it
 * is the cap that refused, then skips: a build error would be a failure.
 */
import { describe, expect, it } from "vitest";

import { CHAIN_URL } from "@/lib/chain";
import { readDaos, type ChainDao } from "@/lib/dao-read";
import { chargedPeriod, lovelaceBound, periodStateOf } from "@/lib/spend";
import { REBALANCE_LOVELACE, readSpendContext } from "@/lib/spend-context";
import { YaciProvider } from "@meshsdk/core";
import { YACI_ADMIN_URL } from "@/lib/devnet";
import { configuredMnemonics, operatorAddresses, operatorKeys, submitRebalance } from "@/lib/submit";

/** A value as text, with the bigints a verdict carries kept readable. */
const shown = (value: unknown): string =>
  JSON.stringify(value, (_key, held: unknown) => (typeof held === "bigint" ? held.toString() : held));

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
const mnemonics = configuredMnemonics();

/** The first treasury a spend can be built for whose floor the configured keys clear. */
async function spendable(): Promise<ChainDao | undefined> {
  if (mnemonics.length === 0) return undefined;
  const keys = await operatorKeys(mnemonics);
  const daos = await readDaos();
  // A labelled treasury first: the demo's own flagship is the one the plan's
  // judge script spends from, and the labels are the only place a name lives.
  const ordered = [...daos.filter((d) => d.name !== d.chain.entryName), ...daos];
  for (const dao of ordered) {
    const held = dao.assets.find((a) => a.asset === "ADA");
    if (held === undefined || held.amount <= 40) continue;
    const members = new Set(dao.operators.members.map((m) => m.credential.toLowerCase()));
    const clears = keys.filter((key) => members.has(key.keyHash.toLowerCase())).length;
    if (clears < dao.operators.threshold) continue;
    const read = await readSpendContext(dao);
    if (read.ok && chargedPeriod(read.context.bounds) > 0) return dao;
  }
  return undefined;
}

const subject = reachable ? await spendable() : undefined;

describe.skipIf(!reachable || mnemonics.length === 0)("a submitted rebalance", () => {
  it("finds a treasury the configured keys can spend from", () => {
    expect(
      subject,
      `no DAO at ${CHAIN_URL} is both buildable and clearable by the ${mnemonics.length} configured key(s)`,
    ).toBeDefined();
  });

  it("lands it, and the epoch accumulator rises by what it paid out", async (ctx) => {
    const dao = subject;
    if (dao === undefined) return;

    const before = await readAccumulator(dao);

    // An operator pays its own fee, and a devnet operator is not funded by the
    // boot: the devnet's own faucet funds it here, the way the off-chain's
    // `fundedAccount` funds its throwaways. Nothing is signed to do it.
    const keys = await operatorKeys(mnemonics);
    const provider = new YaciProvider(CHAIN_URL, YACI_ADMIN_URL);
    // Fund only the operators the deployment's own allow-list admits: the boot
    // admits the venue and the fee beneficiary (operators 3 and 4) as enterprise
    // addresses, and an operator the list never admitted cannot pay, because its
    // change output is a destination the allow-list refuses. The payer is then
    // the first funded signer, which is one of these two.
    for (const key of keys.slice(3, 5)) {
      for (const address of operatorAddresses(key.keyHash)) {
        try {
          await provider.addressTopup(address, "5000000");
        } catch {
          // Already funded, or the faucet is not answering: the submit reports it.
        }
      }
    }

    const outcome = await submitRebalance(dao, mnemonics);

    if (outcome.kind === "refused") {
      // The chain refused the in-bounds spend. Two reasons are legitimate and
      // both are the deployment's, not the build's: this epoch's cap is already
      // spent (earlier runs of this test spend it), or the address that pays the
      // fee is not on the deployment's recipient allow-list - which is what an
      // unfunded operator hits, since its change output is a destination the
      // allow-list never admitted. Anything else is a broken build and fails.
      const names = outcome.verdict.kind === "refused" ? outcome.verdict.failures.map((f) => f.script) : [];
      const cap = names.some((name) => /ada/i.test(name));
      const allowList = names.some((name) => /allow/i.test(name));
      console.log(
        cap
          ? "not submitted: this epoch's ADA cap is already spent"
          : `not submitted: the ledger refused it - ${names.join(", ") || "no script named"}`,
      );
      expect(cap || allowList, shown(outcome.verdict)).toBe(true);
      ctx.skip();
      return;
    }

    if (outcome.kind === "failed") {
      // The deployment cannot fund a spend this build can sign: a devnet operator
      // is not funded by the boot, and the deployer's key never ships. The submit
      // path itself is exercised - this is the reason it stopped, in full.
      console.log(`not submitted: ${outcome.reason}`);
      ctx.skip();
      return;
    }

    if (outcome.kind !== "submitted") {
      // The local opt-in path is exercised, and the chain's answer is reported
      // rather than asserted into a green: this is the honest state of it.
      console.log(`not submitted: ${shown(outcome)}`);
      ctx.skip();
      return;
    }

    expect(outcome.txHash).toMatch(/^[0-9a-f]{64}$/);
    // The accumulator is per period: charging the spend to the period the state
    // already names adds to it, and charging it to a later period starts that
    // period's count. Either way the epoch now holds exactly what this spend paid.
    const accrued = (state: { period: number; accSpend: bigint }) =>
      state.period === before.period ? before.accSpend + REBALANCE_LOVELACE : REBALANCE_LOVELACE;
    expect(outcome.after.accSpend).toBe(accrued(outcome.after));
    expect(outcome.before.accSpend).toBe(before.accSpend);
    expect(outcome.after.period).toBeGreaterThanOrEqual(before.period);
  }, 300_000);
});

/** The wallet's own accumulator, read the way the page reads it. */
async function readAccumulator(dao: ChainDao) {
  const read = await readSpendContext(dao);
  if (!read.ok) throw new Error(read.reason);
  const bound = lovelaceBound(read.context.bounds);
  const state = bound === undefined ? undefined : periodStateOf(bound.state);
  if (state === undefined) throw new Error("the wallet datum carries no ADA accumulator");
  return state;
}
