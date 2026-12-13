/**
 * The venue flow's fourth stage: the pool the treasury supplies liquidity to.
 *
 * **The treasury never creates a pool.** Funding an AMM's reserves is what a
 * pool creator does - a different business from joining one - so the fixture
 * creates it with the funder's own ADA and the fixture's asset, and the
 * treasury's flow only ever joins a pool that already exists. That is also what
 * keeps the demo honest: the treasury's own action is an *order*, and the
 * venue's scooper is what turns it into a position.
 *
 * What the venue's `pool.pool.mint` demands of a creation, every clause read off
 * the pinned source (`validators/pool.ak`, `CreatePool` at `:343`):
 *
 *  - the **identifier** comes from the transaction's first input,
 *    `blake2b_256(txId ∥ 0x23 ∥ index)[4:]`, and the pool's three token names
 *    are `000643b0 ∥ id` (ref), `000de140 ∥ id` (NFT), `0014df10 ∥ id` (LP);
 *  - the asset pair must be **strictly ascending** by `(policy, name)`, which
 *    ADA satisfies for free - an empty policy sorts first;
 *  - the mint must be exactly `{ref: 1, nft: 1, lp: ⌊√(a·b)⌋}` and *nothing
 *    else*: the whole mint map is compared, which is why the fixture's asset is
 *    minted by `venue-fund` and never here;
 *  - the pool output holds exactly three tokens (ADA, the second asset, the
 *    NFT), with `lovelace = protocol_fees + pool_quantity_a`, carries the
 *    `PoolDatum`, and sits at the pool script's address *with the pool's stake
 *    credential* - pure address metadata, not a check on any script;
 *  - the settings UTxO must be the **only** reference input, because the venue
 *    reads `head(reference_inputs)` (`types/settings.ak`) - which is why the
 *    deploy farms the pool's own reference script to sort above it;
 *  - the CIP-68 (100) reference token goes to the settings' `metadata_admin`
 *    with an inline `Void` datum, and the LP tokens may go anywhere - here, the
 *    funder's wallet.
 *
 * The seed is the **canonically smallest** input the flow spends: the ledger
 * sorts a transaction's inputs before the script sees them, so every spendable
 * UTxO of the funder is passed as an input and the smallest one is what the
 * identifier is derived from.
 *
 * Run: `just -f off-chain/Justfile venue-pool` (needs a devnet running, and
 * `venue` + `venue-fund` to have deployed and funded the venue).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  applyParamsToScript,
  deserializeDatum,
  mConStr0,
  mConStr1,
  resolvePaymentKeyHash,
  resolveScriptHash,
} from "@meshsdk/core";
import { blake2b } from "@meshsdk/core-cst";

import {
  Checks,
  counts,
  describeError,
  printReport,
  type Report
} from "../../src/flows/checks.js";
import {
  devnetFunder,
  makeProvider
} from "../lib/devnet.js";
import {
  landTx,
  newTxBuilder,
  spendableUtxos
} from "../../src/flows/chain.js";
import {
  outRefKey
} from "../../src/flows/deploy.js";
import { sortsBefore, venueValidator } from "./sundae.js";

const RECORD = fileURLToPath(new URL("../../.venue/deployment.json", import.meta.url));

const ADA = 1_000_000n;
/** What the pool holds as asset A, net of the protocol fees parked with it. */
const POOL_QUANTITY_A = 100n * ADA;
/** What the pool holds as asset B - the fixture's asset, minted by `venue-fund`. */
const POOL_QUANTITY_B = 1_000n;
/** The pool's own AMM fee, per 10 000 (`bid`/`ask` in the datum). */
const POOL_FEE_PER_10_THOUSAND = 30;
/** The protocol fees the pool starts with; raised to the settings' floor below. */
const PROTOCOL_FEES = 2n * ADA;

type OutRef = { txHash: string; outputIndex: number };

/** `txHash#index`, the same key `outRefKey` builds - for a record's out-ref. */
const refKey = (ref: OutRef): string => `${ref.txHash.toLowerCase()}#${ref.outputIndex}`;

/** The largest integer whose square is at most `n` - the venue's initial LP. */
function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * The pool's identifier: `blake2b_256(txId ∥ '#' ∥ index)[4:]`, the venue's own
 * derivation (`validators/pool.ak:363-391`). `int_to_ident` requires the index
 * to fit one byte, which every output index does. `blake2b.hash(data, 32)`
 * returns the 32-byte digest as 64 hex characters, so dropping the first four
 * *bytes* is dropping the first eight characters.
 */
function poolIdentifier(seed: OutRef): string {
  if (seed.outputIndex > 255) {
    throw new Error(`output index ${seed.outputIndex} does not fit one byte`);
  }
  const preimage = new Uint8Array([...hexToBytes(seed.txHash), 0x23, seed.outputIndex]);
  return blake2b.hash(preimage, 32).slice(8);
}

const log = (message: string): void => console.log(`  ${message}`);

export async function runVenuePool(): Promise<Report> {
  const checks = new Checks();
  try {
    if (!existsSync(RECORD)) {
      throw new Error("no venue deployment - run `just -f off-chain/Justfile venue` first");
    }
    const record = JSON.parse(readFileSync(RECORD, "utf8")) as {
      settings: { policy: string; address: string; utxo: OutRef };
      pool: { hash: string; address: string; ref: OutRef; utxo?: OutRef; identifier?: string };
      poolStake: { hash: string };
      testAsset?: { policy: string; name: string; unit: string };
      treasury: {
        walletAddress: string;
        /** Every published bound, each with the reference UTxO it lives on. */
        spenders: { tag: string; scriptHash: string; ref: OutRef }[];
        /** The wallet's own reference-script UTxO, recorded whole. */
        walletRef: { input: OutRef };
      };
    };
    const provider = makeProvider();
    const funder = await devnetFunder(provider);

    if (record.pool.utxo !== undefined) {
      checks.pass("the pool is already on-chain (adopted)", `at ${record.pool.address}`);
      return { flow: "venue-pool", checks: checks.checks };
    }
    const fixture = record.testAsset;
    if (fixture === undefined) {
      throw new Error("the record has no fixture asset - run `just -f off-chain/Justfile venue-fund` first");
    }

    // ----- the pool's script, exactly as the deploy parameterised it
    const manageScript = applyParamsToScript(
      venueValidator("pool.manage.else"),
      [record.settings.policy],
      "Mesh",
    );
    const manageHash = resolveScriptHash(manageScript, "V3");
    const poolScript = applyParamsToScript(
      venueValidator("pool.pool.mint"),
      [manageHash, record.settings.policy],
      "Mesh",
    );
    const poolHash = resolveScriptHash(poolScript, "V3");
    if (poolHash !== record.pool.hash) {
      throw new Error(`the rebuilt pool script hashes to ${poolHash}, the record names ${record.pool.hash}`);
    }

    // ----- the settings, read the way the venue's own scripts will read them
    const settingsUtxos = await provider.fetchAddressUTxOs(record.settings.address);
    const settingsUtxo = settingsUtxos.find(
      (u) =>
        u.input.txHash === record.settings.utxo.txHash &&
        u.input.outputIndex === record.settings.utxo.outputIndex,
    );
    if (settingsUtxo === undefined) throw new Error("the venue's settings UTxO is not on-chain");
    const settings = deserializeDatum<{
      fields: { int?: number | bigint; fields?: unknown[]; bytes?: string }[];
    }>(settingsUtxo.output.plutusData ?? "");
    const creationFee = BigInt(settings.fields[10]?.int ?? 0);
    // MeshJS decodes integers as BigInts, which `JSON.stringify` refuses, so the
    // datum is rendered with them spelled out - the address's key hash is what
    // this comparison needs.
    const metadataAdmin = JSON.stringify(
      settings.fields[1] ?? {},
      (_key, value) => (typeof value === "bigint" ? value.toString() : value),
    );
    const funderKeyHash = resolvePaymentKeyHash(funder.address);
    checks.pass(
      "the settings UTxO is readable and names the funder as metadata admin",
      `creation fee ${Number(creationFee) / 1e6} ADA, admin key ${funderKeyHash.slice(0, 16)}...`,
    );
    if (!metadataAdmin.includes(funderKeyHash)) {
      throw new Error(
        `the settings' metadata_admin is not the funder's key (${funderKeyHash}); the metadata token would be paid to the wrong address`,
      );
    }
    const protocolFees = PROTOCOL_FEES > creationFee ? PROTOCOL_FEES : creationFee;

    // ----- the inputs: every spendable UTxO of the funder, smallest first
    const reserved = new Set([
      ...record.treasury.spenders.map((spender) => refKey(spender.ref)),
      refKey(record.treasury.walletRef.input),
      refKey(record.pool.ref),
    ]);
    const spendable = spendableUtxos(await provider.fetchAddressUTxOs(funder.address)).filter(
      (utxo) => !reserved.has(outRefKey(utxo)),
    );
    // The collateral is chosen first and kept out of the input set: a UTxO
    // cannot be both, and the identifier must come from the smallest *input*.
    const lovelaceOf = (utxo: { output: { amount: { unit: string; quantity: string }[] } }): bigint =>
      BigInt(utxo.output.amount.find((asset) => asset.unit === "lovelace")?.quantity ?? "0");
    // A pure-ADA UTxO is the conventional collateral, but every UTxO this
    // account has left after minting the fixture carries the fixture's asset -
    // so an asset-bearing one is used, which the ledger allows since Vasil.
    const collateral =
      spendable.find((utxo) => utxo.output.amount.length === 1 && lovelaceOf(utxo) >= 5_000_000n) ??
      spendable.find((utxo) => lovelaceOf(utxo) >= 5_000_000n);
    if (collateral === undefined) {
      throw new Error("the funder holds no UTxO with 5 ADA to use as collateral");
    }
    const inputs = spendable
      .filter((utxo) => utxo !== collateral)
      .sort((a, b) => (sortsBefore(a.input, b.input) ? -1 : 1));
    const seed = inputs[0];
    if (seed === undefined) throw new Error("the funder holds no spendable UTxO");
    const held = inputs.reduce(
      (sum, utxo) => sum + BigInt(utxo.output.amount.find((a) => a.unit === fixture.unit)?.quantity ?? "0"),
      0n,
    );
    if (held < POOL_QUANTITY_B) {
      throw new Error(`the funder holds ${held} units of the fixture, the pool needs ${POOL_QUANTITY_B}`);
    }

    const identifier = poolIdentifier(seed.input);
    const refName = `000643b0${identifier}`;
    const nftName = `000de140${identifier}`;
    const lpName = `0014df10${identifier}`;
    const circulatingLp = isqrt(POOL_QUANTITY_A * POOL_QUANTITY_B);
    checks.pass(
      "the identifier is derived from the seed UTxO the ledger will sort first",
      `${identifier} - ${POOL_QUANTITY_A / ADA} ADA + ${POOL_QUANTITY_B} units, ${circulatingLp} LP`,
    );

    // ----- the pool's datum, field for field (`types/pool.PoolDatum`)
    const assetsData = [
      ["", ""],
      [fixture.policy, fixture.name],
    ];
    const poolDatum = mConStr0([
      identifier,
      assetsData,
      circulatingLp,
      POOL_FEE_PER_10_THOUSAND,
      POOL_FEE_PER_10_THOUSAND,
      mConStr1([]),
      0,
      protocolFees,
    ]);
    // Outputs, in the order the redeemer's indices name them.
    const redeemer = mConStr1([assetsData, 0, 1]);
    const poolValue = [
      { unit: "lovelace", quantity: (protocolFees + POOL_QUANTITY_A).toString() },
      { unit: fixture.unit, quantity: POOL_QUANTITY_B.toString() },
      { unit: `${poolHash}${nftName}`, quantity: "1" },
    ];
    checks.scenario("the pool");
    const poolTx = await landTx(
      provider,
      "create the pool",
      async () => {
        // MeshJS flushes a queued mint on the *next* builder call, and refuses
        // to flush one whose script or redeemer it has not been given - so each
        // of the pool's three tokens is minted with its own script + redeemer,
        // all three identical (which `queueMint` requires for one policy).
        const minted = [
          { name: refName, quantity: "1" },
          { name: nftName, quantity: "1" },
          { name: lpName, quantity: circulatingLp.toString() },
        ];
        const builder = newTxBuilder(provider);
        for (const token of minted) {
          builder
            // `mintPlutusScriptV3` marks the *next* mint as Plutus, so it has to
            // be repeated for each token.
            .mintPlutusScriptV3()
            .mint(token.quantity, poolHash, token.name)
            .mintRedeemerValue(redeemer)
            .mintingScript(poolScript);
        }
        builder
          // The settings must be the *only* reference input: the venue reads
          // `head(reference_inputs)`.
          .readOnlyTxInReference(record.settings.utxo.txHash, record.settings.utxo.outputIndex);
        for (const utxo of inputs) {
          builder.txIn(utxo.input.txHash, utxo.input.outputIndex, utxo.output.amount, utxo.output.address);
        }
        return builder
          .txOut(record.pool.address, poolValue)
          .txOutInlineDatumValue(poolDatum)
          .txOut(funder.address, [{ unit: `${poolHash}${refName}`, quantity: "1" }])
          .txOutInlineDatumValue(mConStr0([]))
          .txOut(funder.address, [{ unit: `${poolHash}${lpName}`, quantity: circulatingLp.toString() }])
          .txInCollateral(
            collateral.input.txHash,
            collateral.input.outputIndex,
            collateral.output.amount,
            collateral.output.address,
          )
          .changeAddress(funder.address)
          .selectUtxosFrom(inputs)
          .complete();
      },
      [funder],
      log,
    );
    checks.pass("the pool is created", `tx ${poolTx.slice(0, 16)}...`);

    // ----- what the chain says the pool is now
    const poolUtxo = (await provider.fetchAddressUTxOs(record.pool.address)).find((utxo) =>
      utxo.output.amount.some((asset) => asset.unit === `${poolHash}${nftName}`),
    );
    if (poolUtxo === undefined) throw new Error("no output at the pool's address holds the pool NFT");
    const value = poolUtxo.output.amount;
    checks.record(
      "the pool holds exactly ADA, the second asset and its NFT",
      value.length === 3 &&
        BigInt(value.find((a) => a.unit === "lovelace")?.quantity ?? "0") === protocolFees + POOL_QUANTITY_A &&
        BigInt(value.find((a) => a.unit === fixture.unit)?.quantity ?? "0") === POOL_QUANTITY_B &&
        BigInt(value.find((a) => a.unit === `${poolHash}${nftName}`)?.quantity ?? "0") === 1n,
      value.map((a) => `${a.quantity} ${a.unit.slice(0, 10)}`).join(", "),
    );
    const onChainDatum = String(poolUtxo.output.plutusData ?? "");
    checks.record(
      "the pool's datum carries the identifier the seed derived",
      onChainDatum.includes(identifier),
      `datum ${onChainDatum.length / 2} bytes, identifier ${identifier.slice(0, 16)}...`,
    );

    writeFileSync(
      RECORD,
      `${JSON.stringify(
        {
          ...record,
          pool: {
            ...record.pool,
            utxo: poolUtxo.input,
            identifier,
            quantityA: POOL_QUANTITY_A.toString(),
            quantityB: POOL_QUANTITY_B.toString(),
            protocolFees: protocolFees.toString(),
            circulatingLp: circulatingLp.toString(),
            nftName,
            lpName,
            refName,
          },
        },
        null,
        2,
      )}\n`,
    );
    log(`recorded the pool in ${RECORD}`);

    return { flow: "venue-pool", checks: checks.checks };
  } catch (err) {
    return { flow: "venue-pool", checks: checks.checks, error: describeError(err) };
  }
}

async function main(): Promise<void> {
  const report = await runVenuePool();
  printReport(report);
  const { passed, failed } = counts(report);
  console.log(`\n${passed} checks passed, ${failed} failed.`);
  if (failed > 0 || report.error !== undefined) process.exit(1);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
