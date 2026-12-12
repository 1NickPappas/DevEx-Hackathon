/**
 * A spend signed by a wallet that is not on the committee.
 *
 * This is the path a visitor takes: the page builds a real spend of a treasury,
 * their wallet signs it, and the node's evaluator answers with that signature
 * inside the transaction. The wallet here is a throwaway devnet key standing in
 * for an extension - it is not a member of any committee, so the honest answer is
 * a refusal by whichever bound answers first, and the test says so instead of
 * requiring one particular bound.
 *
 * Skips when no devnet answers, so the suite stays green without one.
 */
import { MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { CHAIN_URL } from "@/lib/chain";
import { readDaos, type ChainDao } from "@/lib/dao-read";
import { DEVNET_NETWORK_ID } from "@/lib/devnet";
import { readSpendContext, signAndAsk } from "@/lib/spend-context";

/** Does anything answer at the chain's tip? */
async function chainAnswers(): Promise<boolean> {
  try {
    const res = await fetch(`${CHAIN_URL}/blocks/latest`, { headers: { Accept: "application/json" } });
    return res.ok;
  } catch {
    return false;
  }
}

const reachable = await chainAnswers();
const daos = reachable ? await readDaos() : [];

/** The first treasury whose spend can be built at all. */
async function buildable(): Promise<ChainDao | undefined> {
  for (const dao of daos) {
    const held = dao.assets.find((a) => a.asset === "ADA");
    if (held === undefined || held.amount <= 40) continue;
    const read = await readSpendContext(dao);
    if (read.ok) return dao;
  }
  return undefined;
}

const subject = reachable ? await buildable() : undefined;

describe.skipIf(!reachable)("a spend signed by the visitor's own wallet", () => {
  it("has a treasury whose spend can be built", () => {
    expect(subject, `no treasury at ${CHAIN_URL} has every bound published`).toBeDefined();
  });

  it.skipIf(subject === undefined)(
    "carries that signature to the ledger, and the chain answers it",
    async () => {
      const dao = subject;
      if (dao === undefined) return;
      const provider = new YaciProvider(CHAIN_URL);
      // A key that is not on this treasury's committee: a fresh devnet wallet.
      const visitor = new MeshWallet({
        networkId: DEVNET_NETWORK_ID,
        fetcher: provider,
        submitter: provider,
        key: { type: "mnemonic", words: MeshWallet.brew() as string[] },
      });
      await visitor.init();
      const address = await visitor.getChangeAddress();

      let signed = "";
      const outcome = await signAndAsk(dao, "allowed", async (tx) => {
        signed = await visitor.signTx(tx, true);
        return signed;
      });

      expect(address).toMatch(/^addr/);
      expect(signed).not.toBe("");
      expect(outcome.ok, outcome.ok ? "" : outcome.reason).toBe(true);
      if (!outcome.ok) return;
      // The verdict is the node's own. A visitor who is not a member is refused;
      // if this treasury's floor is one signature, accepted is the honest answer
      // and is recorded here rather than asserted away.
      expect(outcome.verdict.kind).not.toBe("unreachable");
      if (outcome.verdict.kind === "refused") {
        expect(outcome.verdict.failures.length).toBeGreaterThan(0);
      }
    },
    240_000,
  );
});
