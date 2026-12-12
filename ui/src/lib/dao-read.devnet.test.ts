/**
 * The reader against a real chain.
 *
 * This is the integration half of the UI's tests: it reads whatever the chain at
 * `CHAIN_URL` actually holds — the local devnet when `VITE_BLOCKFROST_URL` is
 * unset, which is the default — and proves the reader end to end: one directory
 * query finds the deployed DAO, and that DAO's treasury address, balance,
 * operators, bounds, epoch spend and fee terms all come back decoded.
 *
 * It skips itself when nothing answers, so `just -f ui/Justfile test` stays green
 * on a machine without a devnet (mirroring the off-chain integration suites).
 * The unit tests in `decoders.test.ts` always run.
 */
import { describe, expect, it } from "vitest";

import { INDEX_ADDRESS } from "@/index-address.generated";
import { addressUtxos, CHAIN_URL } from "@/lib/chain";
import { readDaos, readDirectory } from "@/lib/dao-read";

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
const daos = reachable ? await readDaos() : [];

describe.skipIf(!reachable)("dao-read against the running chain", () => {
  it("finds at least one DAO through the directory", () => {
    expect(daos.length, `no readable entry at the directory on ${CHAIN_URL}`).toBeGreaterThan(0);
  });

  it("gives every DAO a treasury address, a balance and a sane operator set", () => {
    for (const dao of daos) {
      expect(dao.address, `${dao.id} has no treasury address`).not.toBe("");
      expect(dao.assets.length, `${dao.id} has no balance`).toBeGreaterThan(0);
      expect(dao.assets[0].asset).toBe("ADA");
      expect(Number.isFinite(dao.assets[0].amount)).toBe(true);
      expect(dao.operators.total).toBeGreaterThan(0);
      expect(dao.operators.threshold).toBeGreaterThanOrEqual(1);
      expect(dao.operators.threshold).toBeLessThanOrEqual(dao.operators.total);
    }
  });

  it("reads the first DAO's bounds, epoch spend and fee terms off the chain", () => {
    const dao = daos[0];
    expect(dao.chain.bounds.length, `${dao.id} carries no bound`).toBeGreaterThan(0);
    expect(Number.isFinite(dao.epoch.spentAda)).toBe(true);
    expect(dao.feeTerms.beneficiary.credential).toHaveLength(56);
    expect(dao.feeTerms.rateBps).toBeGreaterThanOrEqual(0);
  });

  it("accounts for every entry at the directory, read or skipped", async () => {
    // The directory keeps every entry ever written to it, including one from
    // before the `config` field existed. That one must be counted and skipped,
    // never thrown on - so the read survives it and still returns the rest.
    // This asserts nothing is silently dropped; it does not require a stale
    // entry to be present.
    const raw = await addressUtxos(INDEX_ADDRESS!);
    const read = await readDirectory();

    expect(raw.length).toBeGreaterThan(0);
    expect(read.skipped).toBeGreaterThanOrEqual(0);
    expect(read.daos.length + read.skipped).toBe(raw.length);
  });
});
