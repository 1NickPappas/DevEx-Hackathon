/**
 * The venue flow, third stage: **the treasury's own DeFi action** - it submits a
 * liquidity order to the venue's order script.
 *
 * This is what "provide liquidity" means here. The treasury does not call the
 * pool: it pays the venue's `order` script the assets plus a datum that names
 * where the result must go, and a permissionless scooper later executes the
 * order against a pool, paying the LP to that destination. The destination we
 * name is our own adapter, with the `PositionDatum` label attached - which is
 * why "positions return to the treasury" is a property of the venue's rules
 * rather than our bookkeeping.
 *
 * `pool_ident` is `None`, so the order is not bound to any pool and can be
 * submitted before the fixture pool exists - the whole treasury action is
 * provable on a devnet that has no pool at all.
 *
 * Two things are checked here, and the second is the interesting one:
 *   - the order lands at the order script's address, and its inline datum says
 *     what we meant it to say (destination = the adapter's script credential,
 *     details = a `Deposit` of the ADA/token pair);
 *   - the *same* spend aimed straight at the pool's address is refused, by the
 *     recipient allow-list, naming the bound that refused it. That is the
 *     difference between a liquidity provider and a pool creator, enforced.
 *
 * OPEN: the spend that submits the order is still refused, by the *service-fee
 * rate cap* - `Reward[0] failed: Error evaluated`, with the published cap's own
 * hash.
 *
 * What has been **ruled out** by reading the chain and the scripts (all of it
 * re-checkable from the record, nothing inferred):
 *   - the settings read. The UTxO is a reference input; its datum is inline; it
 *     decodes as the library's `SettingsDatum` (three fields, `next: None`); its
 *     `current` decodes as our `TreasurySettings` (`apply_delay` 3_600_000, fee
 *     `{VerificationKey cccc4c71..., 500 bps}`); and it carries the settings NFT
 *     under the policy the published cap was parameterised with. That is
 *     everything `contracts_library/settings/utils.get_settings_datum` wants -
 *     whose source **is** on disk, under
 *     `on-chain/build/packages/input-output-hk-contracts-library-aiken/`, as is
 *     `smart_wallet/withdrawal.reference_withdraw`, which the cap's handler
 *     calls around the fee rule.
 *   - the arithmetic. The charge is 1 ADA against a 21 ADA movement, and the
 *     governed rate is 500 bps: `1_000_000 * 10_000 <= 500 * 21_000_000`. The
 *     fee carries no non-ADA assets, so the per-asset leg is vacuously true.
 *   - the stateless rule. `reference_withdraw` is
 *     `role_stateless_unchanged(...) && rule(self)`, and the stateless half reads
 *     the `spenders` entry for the script's *own* hash off the wallet UTxO on
 *     both sides (`own_data_from` fails the transaction if either side is
 *     missing, or if its `WalletDatum` does not list that hash). The wallet
 *     UTxO's own datum lists this cap with `Data 0`; the flow's continuation
 *     datum does too (`next: () => 0`); and the wallet output carries the NFT
 *     and the inline datum `wallet_datum` looks for.
 *   - the rebuild. The guard below compares every rebuilt bound's hash with the
 *     published one and it **passes**: the flow parameterises all five bounds
 *     exactly as the deployment did.
 * What is left is therefore something about *this* transaction rather than
 * about the cap's inputs - and it is worth knowing that `boundsFor` rebuilds
 * **five** bounds for this config while the deployed wallet is documented as
 * carrying **six** (the record's config names no transaction-fee cap), so the
 * invoked set and the datum's set are not obviously the same size. The next
 * step is the evaluator's own trace rather than more reading: raise the fuel and
 * see what the CEK machine was doing when the cap errored.
 *
 * Note the mirror's `datum` is the wallet's *new* state (`walletDatumFor`), not
 * the one its UTxO carries.
 *
 * The wallet's spend uses the reference-script form (`walletSpendPartsWithReferences`):
 * a wallet invokes every spender on every spend, and the six bounds cannot fit
 * inlined under the ledger's 16384-byte limit.
 *
 * Run: `just -f off-chain/Justfile venue-order` (needs a devnet, a deployment
 * from `venue`, and the fixture asset deposited by `venue-fund`).
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  type Asset,
  type Data,
  deserializeAddress,
  deserializeDatum,
  mConStr0,
  mConStr1,
  output,
  type PlutusScript,
  referenceInput,
  resolveScriptHash,
  type UTxO,
} from "@meshsdk/core";

import { Checks, counts, describeError, printReport, type Report } from "../lib/checks.js";
import { attributeRefusal, firstLine, type RefusalExpectation } from "../lib/refusal.js";
import {
  buildWith,
  chainNowMs,
  devnetFunder,
  landTx,
  makeProvider,
  spendableUtxos,
} from "../lib/devnet.js";
import {
  boundsFor,
  periodEnd,
  subtractAssets,
  WALLET_TOKEN_NAME,
  walletDatumFor,
} from "../lib/deploy.js";
import { walletSpendPartsWithReferences } from "../treasury/assemble.js";

const RECORD = fileURLToPath(new URL("../../.venue/deployment.json", import.meta.url));

/** What the treasury offers the pool: 20 ADA and 500 units of the fixture's asset. */
const OFFER_ADA = 20_000_000n;
const OFFER_ASSET = 500n;

/** The fee the order will tolerate, in lovelace (their base + incremental). */
const MAX_PROTOCOL_FEE = 3_000_000n;

/**
 * What the treasury pays the service beneficiary for this spend. The governed
 * rate is a cap, but a spend that charges nothing leaves the cap's own rule
 * with no output to read, so it must be paid - 1 ADA against a 21 ADA movement
 * is under the community's 5%.
 */
const SERVICE_FEE = 1_000_000n;

interface OutRef {
  txHash: string;
  outputIndex: number;
}

interface Deployment {
  order: { hash: string; address: string };
  pool: { hash: string; address: string; ref: OutRef };
  adapter: { hash: string; address: string };
  testAsset: { policy: string; name: string; unit: string };
  treasury: {
    walletAddress: string;
    walletHash: string;
    walletScript: { code: string; version: string };
    /** The reference-script UTxO that witnesses the wallet: recorded whole. */
    walletRef: UTxO;
    spenders: { tag: string; scriptHash: string; ref: OutRef }[];
    initialDatum: unknown;
    /** The wallet's M-of-N config, which every spend reads as a reference input. */
    configUtxo: UTxO;
    /** The terms the deployment was built with: who is paid, and at what rate. */
    daoConfig: { feeBeneficiary: string; feeBps: number };
    /** The governed service-fee terms, read the same way by the fee-rate cap. */
    settingsUtxo: OutRef;
    interval: number;
  };
}

function readRecord(): Deployment {
  if (!existsSync(RECORD)) {
    throw new Error(`no deployment at ${RECORD} - run the venue stage first`);
  }
  return JSON.parse(readFileSync(RECORD, "utf8")) as Deployment;
}

/** One canonical spelling for an out-ref. */
function refKey(input: OutRef): string {
  return `${input.txHash}#${input.outputIndex}`;
}

/**
 * A `Credential` in Plutus data: our contracts are scripts, so the payment
 * credential is the `Script` alternative, and a script address with no stake
 * credential is `None`.
 */
function scriptAddressData(address: string): Data {
  const { scriptHash, stakeCredential } = deserializeAddress(address);
  return mConStr0([
    mConStr1([scriptHash]), // Credential::Script
    stakeCredential === undefined ? mConStr1([]) : mConStr0([mConStr1([stakeCredential.hash])]),
  ]);
}

/** `SingletonValue = (PolicyId, AssetName, Int)` - a tuple, so a bare list. */
function singletonValue(unit: string, quantity: bigint): Data {
  const policy = unit === "lovelace" ? "" : unit.slice(0, 56);
  const name = unit === "lovelace" ? "" : unit.slice(56);
  return [policy, name, Number(quantity)];
}

/**
 * The `PositionDatum` we want the venue to attach to the LP it pays us:
 * the venue's own script (the allow-listed one, which for this venue is the
 * order script), the position's policy (the pool that mints the LP), the kind,
 * and when the position was opened.
 */
function positionDatumData(venueHash: string, positionPolicy: string, openedAt: number): Data {
  return mConStr0([
    venueHash,
    positionPolicy,
    mConStr0([]), // VenueKind::Dex
    openedAt,
  ]);
}

/**
 * The order's datum. Field order is the venue's own:
 * `pool_ident, owner, max_protocol_fee, destination, details, extension`.
 */
function orderDatumData(p: {
  ownerKeyHash: string;
  adapterAddress: string;
  venueHash: string;
  positionPolicy: string;
  assets: { unit: string; quantity: bigint }[];
  openedAt: number;
}): Data {
  return mConStr0([
    mConStr1([]), // pool_ident: None - any pool with the right assets
    mConStr0([p.ownerKeyHash]), // MultisigScript::Signature
    Number(MAX_PROTOCOL_FEE),
    // Destination::Fixed { address, datum }
    mConStr0([
      scriptAddressData(p.adapterAddress),
      mConStr1([
        positionDatumData(p.venueHash, p.positionPolicy, p.openedAt),
      ]), // Datum::InlineDatum
    ]),
    // Order::Deposit { assets: (SingletonValue, SingletonValue) }
    { alternative: 2, fields: [p.assets.map((a) => singletonValue(a.unit, a.quantity))] },
    mConStr0([]), // extension: void
  ]);
}

export async function runVenueOrder(): Promise<Report> {
  const checks = new Checks();
  const log = (line: string) => console.log(line);

  try {
    const provider = makeProvider();
    const funder = await devnetFunder(provider);
    const record = readRecord();

    const walletScript: PlutusScript = {
      code: record.treasury.walletScript.code,
      version: record.treasury.walletScript.version as PlutusScript["version"],
    };

    // ----- the UTxOs the spend names, read from the chain ----------------
    const reserved = new Set([
      refKey(record.treasury.walletRef.input),
      refKey(record.pool.ref),
      ...record.treasury.spenders.map((spender) => refKey(spender.ref)),
    ]);

    const walletUtxos = await provider.fetchAddressUTxOs(record.treasury.walletAddress);
    const held = walletUtxos.find((utxo) =>
      utxo.output.amount.some((asset) => asset.unit === record.testAsset.unit),
    );
    if (held === undefined) {
      throw new Error(
        `the treasury holds no ${record.testAsset.unit.slice(0, 16)}... - run the funding stage first`,
      );
    }
    // The provider hands back a `dataHash` beside an inline `plutusData`, and
    // MeshJS refuses a UTxO whose `dataHash` is not the hash of its
    // `plutusData`. The wallet carries its datum inline: keep what it is.
    const walletUtxo: UTxO = {
      input: held.input,
      output: {
        address: held.output.address,
        amount: held.output.amount,
        plutusData: held.output.plutusData,
        scriptRef: held.output.scriptRef,
      },
    };

    // The reference-script UTxO is never spent, so the record's copy of it is
    // still exactly what is on the chain. The wallet's config is recorded whole
    // for the same reason; only the fee terms are fetched by out-ref.
    const walletRefUtxo = record.treasury.walletRef;
    const [feeTerms] = await provider.fetchUTxOs(
      record.treasury.settingsUtxo.txHash,
      record.treasury.settingsUtxo.outputIndex,
    );
    const spenderRefs = await Promise.all(
      record.treasury.spenders.map(async (spender) => {
        const [utxo] = await provider.fetchUTxOs(spender.ref.txHash, spender.ref.outputIndex);
        return { spender, utxo };
      }),
    );

    // ----- the order's datum --------------------------------------------
    checks.scenario("the order's datum");
    const openedAt = await chainNowMs();
    // MeshJS carries quantities as strings; bigints are for our own arithmetic.
    const offer = [
      { unit: "lovelace", quantity: OFFER_ADA.toString() },
      { unit: record.testAsset.unit, quantity: OFFER_ASSET.toString() },
    ] satisfies Asset[];
    const orderDatum = orderDatumData({
      ownerKeyHash: funderKeyHashOf(funder),
      adapterAddress: record.adapter.address,
      // The venue's identity in our allow-list is the order script: that is the
      // script the treasury pays, so that is what the position's label names.
      venueHash: record.order.hash,
      positionPolicy: record.pool.hash,
      assets: offer,
      openedAt,
    });
    checks.pass(
      "the order names the adapter as its destination",
      `destination ${record.adapter.address.slice(0, 24)}..., deposit ${Number(OFFER_ADA) / 1e6} ADA + ${OFFER_ASSET} units`,
    );

    const validFrom = openedAt;
    const validUntil = openedAt + record.treasury.interval;
    const wallet = {
      script: walletScript,
      hash: record.treasury.walletHash,
      utxo: walletRefUtxo!,
    };
    // The bounds, rebuilt from the config this deployment recorded: the wallet's
    // new datum *is* the bounds' own accumulators, and only they know how to
    // advance them. Their scripts are the ones already published on the chain -
    // the record names each one, so spending this wallet deploys nothing.
    const settingsUnit = feeTerms!.output.amount.find((asset) => asset.unit !== "lovelace");
    const bounds = boundsFor(record.treasury.daoConfig as never, {
      wallet: { kind: "script", hash: record.treasury.walletHash },
      walletTokenName: WALLET_TOKEN_NAME,
      treasuryPolicy: (settingsUnit?.unit ?? "").slice(0, 56),
      interval: record.treasury.interval,
    });
    log(
      `  fee terms datum: ${feeTerms!.output.plutusData === undefined ? "ABSENT" : String(feeTerms!.output.plutusData).slice(0, 24)}`,
    );
    log(
      `  config datum: ${record.treasury.configUtxo.output.plutusData === undefined ? "ABSENT" : String(record.treasury.configUtxo.output.plutusData).slice(0, 24)}`,
    );
    // Every rebuilt bound must hash to the one the deployment published: the
    // config the record carries is the config the wallet was built with, and a
    // bound that rebuilds differently would be witnessed with a script the
    // wallet's own datum does not name - a failure that would otherwise surface
    // as an unexplained script error deep inside the wallet.
    const spenders = bounds.map((bound) => {
      const published = spenderRefs.find(({ spender }) => spender.tag === bound.tag);
      if (published?.utxo === undefined) {
        throw new Error(`the deployment published no script for the "${bound.tag}" bound`);
      }
      const rebuilt = resolveScriptHash(
        bound.script.code,
        bound.script.version as PlutusScript["version"],
      );
      if (rebuilt !== published.spender.scriptHash) {
        throw new Error(
          `the "${bound.tag}" bound rebuilds to ${rebuilt}, but the deployment published ` +
            `${published.spender.scriptHash}: the order flow parameterises it differently`,
        );
      }
      return {
        ...bound,
        ref: { script: walletScript, hash: published.spender.scriptHash, utxo: published.utxo },
      };
    });

    // What this spend moves, and the accumulators it leaves behind: the epoch
    // caps charge to the period's totals, and the fee cap reads the same
    // movement to check the charge against the governed rate.
    const period = periodEnd(validFrom, record.treasury.interval);
    const moved = {
      ada: OFFER_ADA + SERVICE_FEE,
      assets: { [record.testAsset.unit]: OFFER_ASSET },
    };
    const next = { period, ada: moved.ada, assets: moved.assets };

    // MeshJS refuses a zero quantity in an output, and an offer can consume a
    // unit exactly. Drop those entries - but never lovelace: the coin is what
    // makes the continuation output a UTxO at all.
    const changeAmount = subtractAssets(walletUtxo.output.amount, [
      ...offer,
      { unit: "lovelace", quantity: SERVICE_FEE.toString() },
    ]).filter((asset) => asset.unit === "lovelace" || BigInt(asset.quantity) > 0n);

    // The beneficiary is a key hash; the funder is that key in this deployment.
    const feeBeneficiary = record.treasury.daoConfig.feeBeneficiary;
    checks.record(
      "the service beneficiary is the funder's key",
      funderKeyHashOf(funder) === feeBeneficiary,
      `${feeBeneficiary.slice(0, 16)}...`,
    );

    /**
     * The parts plus what the service-fee cap reads: the governed terms as a
     * reference input, and the fee actually charged as an output. The cap
     * measures the charge against the governed rate applied to what moved.
     */
    const withFeeTerms = (parts: unknown) => [
      ...(parts as unknown[]),
      referenceInput({ utxo: feeTerms! }),
      output({
        address: funder.enterpriseAddress,
        value: [{ unit: "lovelace", quantity: SERVICE_FEE.toString() }],
      }),
    ];
    const spendParts = (payoutAddress: string) =>
      walletSpendPartsWithReferences({
        wallet,
        walletUtxo,
        // The mirror reads the M-of-N config from here; the fee-rate cap reads
        // the governed terms, which ride along as one more reference input.
        settingsUtxo: record.treasury.configUtxo,
        datum: walletDatumFor(spenders as never, period, next),
        payoutAddress,
        payoutAmount: offer,
        payoutDatum: orderDatum,
        changeAmount,
        signers: [funderKeyHashOf(funder)],
        spenders: spenders as never,
        validFrom,
        validUntil,
        mode: "reference",
      });

    // ----- the treasury's action: submit the order -----------------------
    checks.scenario("the treasury submits the order");
    const orderHash = await landTx(
      provider,
      "submit the liquidity order to the venue's order script",
      async () =>
        buildWith(
          provider,
          funder,
          withFeeTerms(spendParts(record.order.address)),
          spendableUtxos(await provider.fetchAddressUTxOs(funder.address)).filter(
            (utxo) => !reserved.has(refKey(utxo.input)),
          ),
        ),
      [funder],
      log,
    );
    checks.pass("the order was submitted", `${orderHash.slice(0, 16)}...`);

    // ----- what actually landed ------------------------------------------
    checks.scenario("what the order says");
    const orderUtxos = await provider.fetchAddressUTxOs(record.order.address);
    const orderUtxo = orderUtxos.find((utxo) => utxo.input.txHash === orderHash);
    if (orderUtxo === undefined) {
      checks.fail("the order is at the order script", "no UTxO from that transaction");
    } else {
      const value = orderUtxo.output.amount;
      const ada = value.find((a) => a.unit === "lovelace")?.quantity ?? "0";
      const units = value.find((a) => a.unit === record.testAsset.unit)?.quantity ?? "0";
      checks.record(
        "the order holds what the treasury offered",
        BigInt(ada) === OFFER_ADA && BigInt(units) === OFFER_ASSET,
        `${Number(ada) / 1e6} ADA + ${units} units at ${record.order.address.slice(0, 24)}...`,
      );

      const decoded = deserializeDatum<{
        fields: { alternative: number; fields: unknown[] }[];
      }>(orderUtxo.output.plutusData ?? "");
      // destination = fields[3] :: Fixed { address, datum }; the address's
      // payment credential is a Script, whose hash is the adapter's.
      const destination = decoded.fields[3] as unknown as {
        fields: { fields: { fields: unknown[] }[] }[];
      };
      const credential = destination.fields[0].fields[0] as unknown as {
        fields: string[];
      };
      checks.record(
        "the order's destination is the adapter's script credential",
        credential.fields[0] === record.adapter.hash,
        `${String(credential.fields[0]).slice(0, 16)}... vs adapter ${record.adapter.hash.slice(0, 16)}...`,
      );

      // details = fields[4] :: Deposit { assets } - the pair we offered.
      const details = decoded.fields[4] as unknown as {
        alternative: number;
        fields: (string | number)[][][];
      };
      const [pair] = details.fields as unknown as (string | number)[][][];
      const samePair =
        details.alternative === 2 &&
        pair?.[0]?.[0] === "" &&
        Number(pair?.[0]?.[2]) === Number(OFFER_ADA) &&
        pair?.[1]?.[0] === record.testAsset.policy &&
        Number(pair?.[1]?.[2]) === Number(OFFER_ASSET);
      checks.record(
        "the order's details are a Deposit of the pair the treasury offered",
        samePair,
        `Order alternative ${details.alternative}, ${pair?.[0]?.[2]} ADA + ${pair?.[1]?.[2]} units`,
      );
    }

    // ----- the bound that makes this participation, not creation ---------
    checks.scenario("paying the pool directly");
    const allowList = record.treasury.spenders.find((s) => s.tag === "recipient allow-list");
    if (allowList === undefined) {
      checks.fail("the deployment carries a recipient allow-list", "no such spender");
    } else {
      const expected: RefusalExpectation = {
        hash: allowList.scriptHash,
        purpose: "withdrawal",
      };
      let failure: unknown;
      try {
        await buildWith(
          provider,
          funder,
          withFeeTerms(spendParts(record.pool.address)),
          spendableUtxos(await provider.fetchAddressUTxOs(funder.address)).filter(
            (utxo) => !reserved.has(refKey(utxo.input)),
          ),
        );
      } catch (err) {
        failure = err;
      }
      if (failure === undefined) {
        checks.fail("paying the pool directly is refused", "the transaction was ACCEPTED");
      } else {
        const refusal = attributeRefusal(failure, expected);
        checks.record(
          "paying the pool directly is refused by the recipient allow-list",
          refusal.matched,
          refusal.matched
            ? `rejected by ${allowList.scriptHash}\n${firstLine(failure)}`
            : `${firstLine(failure)} (failing script: ${refusal.script ?? "none reported"})`,
        );
      }
    }

    return { flow: "venue-order", checks: checks.checks };
  } catch (err) {
    return { flow: "venue-order", checks: checks.checks, error: describeError(err) };
  }
}

/** The funder's key hash, as the order's owner. */
function funderKeyHashOf(funder: { address: string }): string {
  return deserializeAddress(funder.address).pubKeyHash;
}

async function main(): Promise<void> {
  const report = await runVenueOrder();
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

export type { Deployment };
