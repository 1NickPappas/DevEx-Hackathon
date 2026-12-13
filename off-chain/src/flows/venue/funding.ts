/**
 * The venue flow, second stage: the fixture's asset, minted and **deposited into
 * the treasury wallet**.
 *
 * Why this exists at all. The treasury can only submit a liquidity order for an
 * asset pair, and the treasury's wallet holds ADA plus its own state token - one
 * asset. So the fixture gives it a second one. Nothing here is a treasury
 * action: a deposit moves value *in*, so no bound applies, and the mint is the
 * fixture's own always-true policy.
 *
 * The deposit goes through the library's own path (`walletDepositParts`) rather
 * than a bare output at the wallet's address: an output without a `WalletDatum`
 * would be unspendable, and the wallet's rules would refuse to read it. The
 * check at the end is therefore not "a token arrived" but "a token arrived and
 * the wallet's datum still decodes with the same spenders".
 *
 * Reads the deployment the first stage recorded, and leaves it untouched: the
 * next stage (the order) reads the wallet's UTxO from the chain.
 *
 * Run: `just -f off-chain/Justfile venue-fund` (needs a devnet running, and
 * `just -f off-chain/Justfile venue` to have deployed the venue).
 */
import { type PlutusScript, resolveScriptHash, type UTxO } from "@meshsdk/core";
import { walletDepositParts } from "@contracts-library/meshjs";

import { decodeWalletSpenders, toBuilderData } from "../chain-recover.js";
import { Checks, describeError } from "../checks.js";
import {
  type Account,
  buildWith,
  type ChainProvider,
  landTx,
  spendableUtxos,
} from "../chain.js";
import { mintTestTokenParts } from "../fixtures.js";
import type { VenueDeployment, VenueStageResult } from "./common.js";

/** How much of the fixture's asset the treasury is given. */
const DEPOSIT = 500n;

/** One out-ref, as the record and the chain both spell it. */
type OutRef = { txHash: string; outputIndex: number };

interface Deployment {
  testAsset: { policy: string; name: string; unit: string };
  treasury: {
    walletAddress: string;
    /** The wallet's own hash, and its code so a later stage can witness it inline. */
    walletHash: string;
    walletScript: { code: string; version: string };
    walletUtxo: { input: OutRef };
    walletRef: { input: OutRef };
    spenders: { tag: string; scriptHash: string; ref: OutRef }[];
    initialDatum: unknown;
  };
  pool: { ref: { txHash: string; outputIndex: number } };
  order: { hash: string; address: string };
  adapter: { hash: string; address: string };
}

/**
 * One canonical spelling for an out-ref. Both sides of the reserve set use it,
 * so a mismatch cannot quietly leave a bound's reference script spendable.
 */
function refKey(input: OutRef): string {
  return `${input.txHash}#${input.outputIndex}`;
}

/** The UTxOs the funder may spend: everything but the reference scripts it holds. */
function spendable(utxos: UTxO[], reserved: Set<string>): UTxO[] {
  return spendableUtxos(utxos).filter((utxo) => !reserved.has(refKey(utxo.input)));
}

export async function venueFunding(p: {
  provider: ChainProvider;
  funder: Account;
  deployment: VenueDeployment;
  log?: (line: string) => void;
}): Promise<VenueStageResult> {
  const checks = new Checks();
  const { provider, funder } = p;
  // The deployment the driver read: this stage needs these fields present.
  const record = p.deployment as Deployment;
  const log = (message: string): void => p.log?.(message);
  const txIds: string[] = [];
  try {

    // Everything the deployment published as a reference script must stay
    // unspent: a bound that cannot be named is a bound that cannot run.
    const reserved = new Set([
      refKey(record.treasury.walletRef.input),
      refKey(record.pool.ref),
      ...record.treasury.spenders.map((spender) => refKey(spender.ref)),
    ]);

    checks.scenario("the fixture's asset");
    const mintHash = await landTx(
      provider,
      "mint the fixture token to the funder",
      // `mintTestTokenParts` builds and returns the transaction itself (its name
      // is about what it mints, not what it hands back), so it is the builder.
      async () =>
        mintTestTokenParts(
          provider,
          funder,
          DEPOSIT * 4n,
          record.testAsset.policy,
          record.testAsset.name,
        ),
      [funder],
      log,
    );
    txIds.push(mintHash);
    checks.pass(
      "the fixture's asset exists",
      `${DEPOSIT * 4n} units of ${record.testAsset.unit.slice(0, 16)}... in ${mintHash.slice(0, 16)}...`,
    );

    // The wallet's script, from the record: the deployment wrote it there, and
    // the reference script UTxO on the chain holds it in a form MeshJS will not
    // accept as an inline witness. Check it is the script the record claims, so
    // a stale record cannot silently witness the wrong script.
    const walletScript: PlutusScript = {
      code: record.treasury.walletScript.code,
      version: record.treasury.walletScript.version as PlutusScript["version"],
    };
    const walletScriptHash = resolveScriptHash(walletScript.code, walletScript.version);
    if (walletScriptHash !== record.treasury.walletHash) {
      throw new Error(
        `the record's wallet script hashes to ${walletScriptHash}, not ${record.treasury.walletHash}`,
      );
    }

    // The wallet's own UTxO, read from the chain rather than the record: the
    // record's copy is only what the deployment left behind. It is the
    // **config** UTxO - the one carrying the spenders' accumulators - and not
    // merely the first one at the address: a UTxO at the wallet's address
    // *without* an inline datum cannot be spent at all, because the wallet's own
    // validator decodes that datum first. A redemption pays the position's
    // proceeds to the wallet's address with no datum, so "the first UTxO" is
    // exactly the output a deposit must not pick.
    //
    // The provider also hands back a `dataHash`, and MeshJS refuses a UTxO whose
    // `dataHash` is not the hash of its `plutusData` - the wallet carries its
    // datum *inline*, so the hash field is noise. Keep exactly what the output
    // is.
    const walletUtxos = await provider.fetchAddressUTxOs(record.treasury.walletAddress);
    const held = walletUtxos.find((utxo) => utxo.output.plutusData !== undefined);
    if (held === undefined) {
      throw new Error("the treasury wallet holds no UTxO carrying its datum");
    }
    const walletUtxo: UTxO = {
      input: held.input,
      output: {
        address: held.output.address,
        amount: held.output.amount,
        plutusData: held.output.plutusData,
        scriptRef: held.output.scriptRef,
      },
    };
    // The wallet's *live* datum: a spend of the wallet (the treasury's order)
    // rewrites it with its accumulators charged, and the deposit has to leave
    // that state exactly as it found it - so the datum it writes is the one it
    // just read, not the deployment's original. The check below is what proves
    // it: a mismatch fails loudly instead of silently resetting a bound.
    const liveSpenders = decodeWalletSpenders(held.output.plutusData);
    if (liveSpenders === null) {
      throw new Error(
        "the treasury wallet's UTxO carries no WalletDatum this flow can decode",
      );
    }

    checks.scenario("the deposit");
    // ADA as well as the fixture's asset: the wallet's own minimum coin is not a
    // spending budget, and a liquidity order needs both legs of the pair.
    const deposit = [
      { unit: "lovelace", quantity: (100n * 1_000_000n).toString() },
      { unit: record.testAsset.unit, quantity: DEPOSIT.toString() },
    ];
    const depositHash = await landTx(
      provider,
      "deposit the fixture token into the wallet",
      async () =>
        buildWith(
          provider,
          funder,
          walletDepositParts({
            script: walletScript,
            walletUtxo,
            // Our wallet's datum carries spenders only (`depositors: []`), so
            // re-emitting the pairs just decoded rebuilds the datum byte for
            // byte; the check below is what holds that claim to account. The
            // pairs go through `toBuilderData` because they were *read* off the
            // chain (BigInts), and a builder serializes the wire's own spelling.
            datum: {
              spenders: liveSpenders.map((s) => ({
                scriptHash: s.scriptHash,
                data: toBuilderData(s.data),
              })),
              depositors: [],
            } as never,
            deposit,
          }),
          spendable(await provider.fetchAddressUTxOs(funder.address), reserved),
        ),
      [funder],
      log,
    );
    txIds.push(depositHash);
    checks.pass(
      "the deposit landed",
      `${DEPOSIT} units in ${depositHash.slice(0, 16)}...`,
    );

    checks.scenario("what the wallet holds now");
    const after = await provider.fetchAddressUTxOs(record.treasury.walletAddress);
    const holding = after.find((utxo) =>
      utxo.output.amount.some((asset) => asset.unit === record.testAsset.unit),
    );
    checks.record(
      "the treasury holds the fixture's asset",
      holding !== undefined,
      holding === undefined
        ? `none of the ${after.length} wallet UTxO(s) carries ${record.testAsset.unit.slice(0, 16)}...`
        : `${holding.output.amount.find((a) => a.unit === record.testAsset.unit)?.quantity} units at ${holding.input.txHash.slice(0, 16)}...`,
    );

    if (holding !== undefined) {
      // The datum is the point: an output at the wallet's address without a
      // decodable `WalletDatum` would be unspendable, and the wallet's rules
      // would refuse to read it. A deposit moves value *in*, so the datum it
      // writes must be the one the wallet already carried - byte for byte,
      // which is the strongest form of "still the same wallet".
      const before = String(held.output.plutusData);
      const after = String(holding.output.plutusData);
      checks.record(
        "the wallet's datum is unchanged by the deposit",
        before === after,
        before === after
          ? `same datum, ${before.length / 2} bytes`
          : `before ${before.slice(0, 24)}... after ${after.slice(0, 24)}...`,
      );
    }

    return { report: { flow: "venue-fund", checks: checks.checks }, deployment: p.deployment, txIds };
  } catch (err) {
    return {
      report: { flow: "venue-fund", checks: checks.checks, error: describeError(err) },
      deployment: p.deployment,
      txIds,
    };
  }
}
