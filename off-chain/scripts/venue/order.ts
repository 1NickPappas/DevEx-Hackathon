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
 * Three refusals stood between this spend and the chain. Each was found by
 * decoding the *built* transaction and the deployed scripts, and each is fixed:
 *
 * 1. the **service-fee rate cap**. `fee_within_rate` bounds everything the
 *    beneficiary *receives* by the governed rate applied to the wallet's net
 *    outflow - and "receives" counts the beneficiary's own change. The venue's
 *    treasury named the funder as its beneficiary, and the funder is also the
 *    payer, so its 1295 ADA change was measured as a fee against a 21 ADA
 *    movement and refused. `venue/sundae.ts` now gives the treasury a
 *    **distinct service account** - a third party, which is what the rule
 *    intends - and lists its address; `lib/treasury/fee_cap.ak` documents the
 *    wart.
 * 2. the **epoch caps**. Both require the transaction's validity range to sit
 *    inside one period (`same_period`), and this flow set
 *    `validUntil = validFrom + interval` - a whole epoch, straddling the
 *    boundary. It now clamps the window with `capPeriodWindow`, the helper
 *    `treasury/assemble.ts` uses for the same reason.
 * 3. the **recipient allow-list**. It matches *addresses*, and the fee output
 *    goes to the beneficiary's enterprise address, so that - not the base
 *    address - is the form the treasury's config has to list.
 *
 * With those three fixed the treasury's spend is **accepted** and the order
 * lands at the order script, and the assertions below read the venue's own
 * `OrderDatum` the way MeshJS actually decodes Plutus data: a constructor
 * alternative and its fields, bytestrings as `{ bytes }`, integers as
 * `{ int }`. The refusal check names the allow-list's withdrawal in full -
 * `withdrawal "<tag>"` - because that whole string is the evaluator's part
 * label, and `attributeRefusal` compares it as one.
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
  mConStr2,
  output,
  type PlutusScript,
  pubKeyAddress,
  referenceInput,
  resolveScriptHash,
  serializeAddressObj,
  type UTxO,
} from "@meshsdk/core";

import { Checks, counts, describeError, printReport, type Report } from "../lib/checks.js";
import { attributeRefusal, firstLine, type RefusalExpectation } from "../lib/refusal.js";
import {
  buildWith,
  chainNowMs,
  devnetFunder,
  devnetSlotConfig,
  landTx,
  makeProvider,
  NETWORK_ID,
  spendableUtxos,
} from "../lib/devnet.js";
import {
  boundsFor,
  capPeriodWindow,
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
      // `cardano/transaction/Datum` is [NoDatum, DatumHash, InlineDatum]:
      // the third constructor, so index 2 - not 1, which is `DatumHash`.
      mConStr2([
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

    // The epoch caps charge the whole outflow to the period the transaction's
    // validity range falls in, and refuse a range that straddles a period
    // boundary - a transaction must lie inside one period. `capPeriodWindow`
    // clamps the window to a short span inside the period containing `openedAt`,
    // which is also the period the accumulators below are written for.
    const { validFrom, validUntil } = capPeriodWindow(
      await devnetSlotConfig(),
      openedAt,
      record.treasury.interval,
    );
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

    // The governed service beneficiary, and the address its fee is paid to.
    //
    // It must not be the payer: the fee-rate cap bounds everything the
    // beneficiary *receives* by the rate applied to the wallet's net outflow,
    // and a payer's own change counts as received. A deployment that names the
    // payer as beneficiary is refused on every spend - correctly, by that rule.
    const feeBeneficiary = record.treasury.daoConfig.feeBeneficiary;
    const beneficiaryAddress = serializeAddressObj(
      pubKeyAddress(feeBeneficiary),
      NETWORK_ID,
    );
    checks.record(
      "the service beneficiary is a key of its own, not the payer",
      funderKeyHashOf(funder) !== feeBeneficiary,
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
        address: beneficiaryAddress,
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

      // Plutus data as MeshJS decodes it: a constructor alternative and its
      // fields, bytestrings as `{ bytes }`, integers as `{ int }`, and a Plutus
      // list as `{ list }`. Alternatives and integers arrive as BigInts, so
      // both are compared numerically - `1n === "1"` is false, and a template
      // literal would render it identically to the string it is not.
      type Plutus = {
        constructor?: number | bigint | string;
        fields?: Plutus[];
        list?: Plutus[];
        bytes?: string;
        int?: number | bigint | string;
      };
      const node = (v: Plutus | undefined): Plutus => v ?? {};
      const hex = (v: Plutus | undefined): string => node(v).bytes ?? "";
      const alt = (v: Plutus | undefined): number => Number(node(v).constructor ?? -1);
      const num = (v: Plutus | undefined): number => Number(node(v).int ?? Number.NaN);

      const decoded = deserializeDatum<Plutus>(orderUtxo.output.plutusData ?? "");

      // destination = fields[3] :: Fixed { address, datum }; the address's
      // payment credential is a `Script` alternative whose single field is the
      // adapter's hash.
      const destination = node(decoded.fields?.[3]);
      const paymentCredential = node(node(destination.fields?.[0]).fields?.[0]);
      const credentialHash = hex(paymentCredential.fields?.[0]);
      // Hex is case-insensitive, and the two sides come from different encoders
      // (MeshJS's datum decoder and the venue's own registry).
      const sameCredential =
        alt(paymentCredential) === 1 &&
        credentialHash.toLowerCase() === record.adapter.hash.toLowerCase();
      checks.record(
        "the order's destination is the adapter's script credential",
        sameCredential,
        `credential ${alt(paymentCredential)} ${credentialHash} vs adapter ` +
          `${record.adapter.hash}`,
      );

      // details = fields[4] :: Deposit { assets } - the pair we offered, as
      // `[(policy, name, quantity)]` entries under one Plutus list.
      const details = node(decoded.fields?.[4]);
      const entries = node(details.fields?.[0]).list ?? [];
      const [adaLeg, assetLeg] = entries.map((entry) => node(entry).list ?? []);
      const assetId = hex(assetLeg?.[0]) + hex(assetLeg?.[1]);
      const samePair =
        alt(details) === 2 &&
        hex(adaLeg?.[0]) === "" &&
        hex(adaLeg?.[1]) === "" &&
        num(adaLeg?.[2]) === Number(OFFER_ADA) &&
        assetId.toLowerCase() === record.testAsset.unit.toLowerCase() &&
        num(assetLeg?.[2]) === Number(OFFER_ASSET);
      checks.record(
        "the order's details are a Deposit of the pair the treasury offered",
        samePair,
        `Order alternative ${alt(details)}, ` +
          `${num(adaLeg?.[2])} ADA + ${num(assetLeg?.[2])} units of ` +
          `${assetId} offered ${record.testAsset.unit}`,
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
        // The evaluator's label is the whole part label, and this flow labels
        // each bound's withdrawal with its tag, so the expectation names it.
        purpose: `withdrawal "${allowList.tag}"`,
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
