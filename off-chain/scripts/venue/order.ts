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
 *
 * **The withdrawal half** (`runVenueOrderWithdrawal`, `--withdrawal`,
 * `just -f off-chain/Justfile venue-withdraw`) is the mirror image and lives in
 * the same file because it is the same script, the same datum and the same
 * venue: the treasury asks the pool for its assets back. It spends the
 * **position at the adapter**, never the wallet, so the wallet's caps and the
 * service fee play no part in it - and because the adapter is a forced
 * forwarder, that spend runs the venue's *delegate*, which admits only the
 * wallet, the adapter and an allow-listed venue as destinations. The order it
 * lands at the order script is `Order::Withdrawal`, the third alternative of
 * `Order` (where `Deposit` is 2), with the position's LP as the amount and
 * `destination = Fixed { adapter, InlineDatum(Void) }`: a withdrawal pays the
 * pair back, not a position, so nothing needs a label - but the datum option is
 * compared byte for byte by `lib/calculation/withdrawal.ak`, so it cannot be
 * omitted. The refusal beside it is the same spend aimed at a script that is
 * *not* an allow-listed venue, attributed to the delegate that refused it.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  applyParamsToScript,
  type Asset,
  certificate,
  collateral,
  customNetwork,
  type Data,
  deserializeAddress,
  deserializeDatum,
  mConStr0,
  mConStr1,
  mConStr2,
  output,
  type PartEntry,
  type PartsInput,
  type PlutusScript,
  pubKeyAddress,
  referenceInput,
  resolveScriptHash,
  serializeAddressObj,
  serializeRewardAddress,
  spend,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";
import { authorizationParts, SETTINGS_TOKEN_NAME } from "@contracts-library/meshjs";

import {
  Checks,
  counts,
  describeError,
  printReport,
  type Report
} from "../../src/flows/checks.js";
import {
  attributeRefusal,
  firstLine,
  type RefusalExpectation
} from "../../src/flows/refusal.js";
import {
  devnetFunder,
  makeProvider,
  type YaciProvider
} from "../lib/devnet.js";
import {
  type Account,
  buildWith,
  chainNowMs,
  devnetSlotConfig,
  landTx,
  NETWORK_ID,
  scriptOutputOf,
  spendableUtxos,
  utxoOf
} from "../../src/flows/chain.js";
import {
  boundsFor,
  capPeriodWindow,
  periodEnd,
  subtractAssets,
  validatorCode,
  WALLET_TOKEN_NAME,
  walletDatumFor
} from "../../src/flows/deploy.js";
import {
  scriptCred
} from "../../src/flows/dao-round.js";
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
  pool: { hash: string; address: string; ref: OutRef; lpName?: string };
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

/**
 * The deployment, as the **withdrawal** path reads it: the same record, plus
 * the parameters the position spend needs - the venue's delegate (rebuilt from
 * them, so a stale record cannot witness a script the chain does not have), the
 * registry the adapter resolves through, and the position `venue-scoop` left at
 * the adapter.
 */
interface WithdrawalDeployment extends Deployment {
  settings: { policy: string; address: string; utxo: OutRef };
  poolStake: { hash: string };
  venueDelegate: { hash: string };
  registry: { policy: string; address: string; utxo: OutRef };
  pool: { hash: string; address: string; ref: OutRef; lpName: string };
  position?: {
    utxo: OutRef | null;
    lp: string;
    poolIdentifier: string;
    poolHash: string;
    lpName: string;
    venue: string;
    openedAt: number;
  };
  withdrawalOrder?: WithdrawalOrder;
}

/** What the withdrawal stage leaves behind, for the fold that follows it. */
interface WithdrawalOrder {
  tx: string;
  utxo: OutRef;
  /** The LP the order offers, in the venue's `SingletonValue` terms. */
  amount: string;
  lpUnit: string;
  /** Where the pair must be paid: the treasury's adapter, as a script address. */
  destination: string;
  venue: string;
  at: string;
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
  // `DeserializedAddress` names the stake credential's hash directly, and gives
  // a script address's stake half in `stakeScriptCredentialHash` ("" when none).
  const { scriptHash, stakeScriptCredentialHash } = deserializeAddress(address);
  return mConStr0([
    mConStr1([scriptHash]), // Credential::Script
    stakeScriptCredentialHash === ""
      ? mConStr1([]) // None
      : mConStr0([mConStr1([stakeScriptCredentialHash])]), // Some(Script hash)
  ]);
}

/** `SingletonValue = (PolicyId, AssetName, Int)` - a tuple, so a bare list. */
function singletonValue(unit: string, quantity: bigint | string): Data {
  const policy = unit === "lovelace" ? "" : unit.slice(0, 56);
  const name = unit === "lovelace" ? "" : unit.slice(56);
  return [policy, name, Number(quantity)];
}

/**
 * Plutus data as MeshJS's `deserializeDatum` decodes it: a constructor is
 * `{ constructor, fields }`, a list `{ list }`, a map `{ map }`, and the
 * primitives are `{ int }` and `{ bytes }`.
 */
type Plutus = {
  constructor?: number | bigint | string;
  fields?: Plutus[];
  list?: Plutus[];
  map?: { k: Plutus; v: Plutus }[];
  bytes?: string;
  int?: number | bigint | string;
};

const node = (v: Plutus | undefined): Plutus => v ?? ({} as Plutus);
const hex = (v: Plutus | undefined): string => node(v).bytes ?? "";
const alt = (v: Plutus | undefined): number => Number(node(v).constructor ?? -1);
const num = (v: Plutus | undefined): number => Number(node(v).int ?? Number.NaN);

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
  assets: Asset[];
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


// --------------------------------------------------------- the withdrawal

/** Lovelace a collateral input must put up (the order's fee is well under an ADA). */
const COLLATERAL_LOVELACE = 5_000_000n;

/**
 * Lovelace the order moves beyond the position's own value. The order script's
 * output must clear its own min-UTxO, and the position's 2 ADA - the deposit's
 * leftover - does not cover it once the LP and the deposit's refunded units ride
 * with it (observed: 2 103 280 needed against 2 000 000 held). The surplus is
 * not a payment: the fold adds it to the pair on its way back to the adapter,
 * and it is also what pays the venue's protocol fee out of the order instead of
 * out of the pool.
 */
const ORDER_COIN_MARGIN = 1_000_000n;

/**
 * Lovelace the order's payer UTxO carries, and the ceiling above which a
 * lovelace-only UTxO counts as the funder's working capital rather than change.
 *
 * The payer is sized rather than picked because the builder's fee estimate is
 * an **upper bound** - MeshJS balances the transaction against the maximum
 * execution units of every script, before evaluating any of them - and the
 * payer has to cover that estimate, the order's own margin and the change
 * output's min-UTxO. What the estimate over-states is not lost: it comes back
 * as the wallet's change output. Offering the funder's working capital instead
 * would sweep all of it into that change output, at an address whose datum-less
 * UTxOs the wallet's own handler cannot spend.
 */
const PAYER_LOVELACE = 4_500_000n;
const PAYER_CAP = 20_000_000n;

/** A builder on the devnet's own slot clock, as `redeem.ts` builds one. */
async function partsBuilder(provider: YaciProvider): Promise<TxBuilder> {
  const slots = await devnetSlotConfig(provider);
  return new TxBuilder({
    network: customNetwork({
      networkId: NETWORK_ID,
      systemStart: slots.zeroTime,
      slotLengthMs: slots.slotLength,
      epochLength: slots.epochLength,
    }),
    provider,
  });
}

/**
 * Open a script's reward account. A withdraw-0 is only valid once its reward
 * account exists (`ConwayWithdrawalsMissingAccounts`), and certificates are not
 * applied before that check - so the registration is a transaction of its own.
 * A *legacy* registration certificate needs no script approval; a Conway
 * `RegCert` would have to be witnessed by the very script being registered.
 *
 * Idempotent: the ledger rejects a second registration, and a credential
 * survives on a devnet that is not reset, so "already registered" is a pass.
 */
async function registerStakeCredential(
  provider: YaciProvider,
  payer: Account,
  scriptHash: string,
): Promise<boolean> {
  try {
    const builder = await partsBuilder(provider);
    const { tx } = await builder.build(
      certificate.legacyStakeRegistration({
        stake: serializeRewardAddress(scriptHash, true, NETWORK_ID),
      }),
      {
        payer: {
          changeAddress: payer.address,
          utxos: spendableUtxos(await payer.wallet.getUtxos()),
        },
      },
    );
    await landTx(provider, "register the delegate's stake credential", async () => tx, [payer], () => {});
    return true;
  } catch (err) {
    if (String((err as Error)?.message ?? err).includes("StakeKeyRegistered")) {
      return false;
    }
    throw err;
  }
}

/**
 * Whether the registry's decoded datum pairs `adapter` with `delegate`. Read
 * structurally - the library's registry is a `Map<ScriptHash, ScriptHash>`
 * inside the settings datum, and MeshJS decodes a Plutus map as
 * `{ map: [{ k, v }] }` - so a missing entry is reported as a missing
 * *prerequisite* rather than surfacing later as an unexplained script failure
 * inside the adapter's forced-forward rule.
 */
function registryMaps(plutusData: string | undefined, adapter: string, delegate: string): boolean {
  if (plutusData === undefined) return false;
  const decoded = deserializeDatum<Plutus>(plutusData);
  const hashOf = (value: Plutus | undefined): string => hex(value).toLowerCase();
  const walk = (value: Plutus | undefined): boolean => {
    const entry = node(value);
    if (
      entry.map?.some(
        (pair) => hashOf(pair.k) === adapter && hashOf(pair.v) === delegate,
      ) === true
    ) {
      return true;
    }
    return (entry.fields ?? []).some(walk) || (entry.list ?? []).some(walk);
  };
  return walk(decoded);
}

/**
 * The order's datum for a **withdrawal**: the `Order` enum's third
 * constructor, where `Deposit` is 2. Field order is the venue's own, exactly as
 * for the deposit above.
 *
 * `amount` is the LP we want burned, as a `SingletonValue`; the venue takes
 * `min(amount, what the order actually holds)`, so offering the position's
 * whole holding is what "the position converts back to the pair" means.
 *
 * The destination is `Fixed { adapter, InlineDatum(Void) }`: a withdrawal pays
 * the *pair* back, not a position, so there is nothing for the treasury's own
 * module to label - but the venue's `do_withdrawal` compares the escrow
 * output's datum option against this one, so `Datum::InlineDatum(Void)` is not
 * decoration and cannot be omitted.
 */
function withdrawalOrderDatumData(p: {
  ownerKeyHash: string;
  adapterAddress: string;
  lpUnit: string;
  amount: bigint;
}): Data {
  return mConStr0([
    mConStr1([]), // pool_ident: None - any pool with the right assets
    mConStr0([p.ownerKeyHash]), // MultisigScript::Signature
    Number(MAX_PROTOCOL_FEE),
    mConStr0([
      scriptAddressData(p.adapterAddress),
      // `cardano/transaction/Datum` is [NoDatum, DatumHash, InlineDatum], and
      // the payload is `Void` - the third constructor, whose payload is the
      // no-fields constructor.
      mConStr2([mConStr0([])]),
    ]),
    // Order::Withdrawal { amount: SingletonValue }
    { alternative: 3, fields: [singletonValue(p.lpUnit, p.amount)] },
    mConStr0([]), // extension: void
  ]);
}

/** Record the withdrawal order, without disturbing the rest of the record. */
function recordWithdrawalOrder(p: {
  tx: string;
  utxo: OutRef;
  amount: bigint;
  lpUnit: string;
  destination: string;
  venue: string;
  atMs: number;
}): void {
  const raw = JSON.parse(readFileSync(RECORD, "utf8")) as Record<string, unknown>;
  raw.withdrawalOrder = {
    tx: p.tx,
    utxo: p.utxo,
    amount: p.amount.toString(),
    lpUnit: p.lpUnit,
    destination: p.destination,
    venue: p.venue,
    at: new Date(p.atMs).toISOString(),
  } satisfies WithdrawalOrder;
  writeFileSync(
    RECORD,
    `${JSON.stringify(raw, (_key, value) => (typeof value === "bigint" ? value.toString() : value), 2)}\n`,
  );
}

/**
 * The venue flow's sixth stage: **the treasury withdraws from the pool** - the
 * order half. The deposit order took the pair *to* the venue; this one brings
 * it back as a `Withdrawal`, and the same scooper folds it.
 *
 * What is spent is the **position at the adapter**, never the wallet. That is
 * not an implementation detail: the position is a venue custody UTxO, its
 * movement is governed by the adapter's *delegate* (`validate_position_spend`,
 * which admits only the wallet, the adapter and an allow-listed venue as
 * destinations), so spending it keeps the wallet's own caps - and the service
 * fee - out of the treasury's exit entirely.
 *
 * In order:
 *  1. Opens the delegate's reward account (idempotent; a *legacy* certificate).
 *     The adapter only runs while its registered delegate's withdraw-0 is
 *     present, and the ledger refuses a withdraw-0 whose account does not exist.
 *  2. Builds the order output at the venue's order script from the position's
 *     own value - the LP it holds, plus the ADA that lets the scooper take the
 *     protocol fee - with the `Withdrawal` datum. The position's *whole* value
 *     moves: the delegate admits no key-address output, so there is no change
 *     to keep.
 *  3. Reads the order back: its value, its destination (the adapter's script
 *     credential, `InlineDatum(Void)`) and its details (a `Withdrawal` of the
 *     LP), the way MeshJS decodes Plutus data.
 *  4. Builds the same spend aimed at a script that is **not** an allow-listed
 *     venue and reports the refusal attributed to the delegate that produced it
 *     - evaluated locally, never submitted.
 *
 * Run: `just -f off-chain/Justfile venue-withdraw` (needs a devnet, the venue
 * deployed (`venue`), the registry entry (`venue-register`) and a position at
 * the adapter (`venue-order` + `venue-scoop`)).
 */
export async function runVenueOrderWithdrawal(): Promise<Report> {
  const checks = new Checks();
  const log = (line: string) => console.log(line);

  try {
    const provider = makeProvider();
    const funder = await devnetFunder(provider);
    const record = readRecord() as WithdrawalDeployment;

    // ----- the two scripts the spend runs, rebuilt from the record ---------
    const adapterScript: PlutusScript = {
      code: applyParamsToScript(
        validatorCode("treasury_liquidity_adapter.else"),
        [record.registry.policy, SETTINGS_TOKEN_NAME],
        "Mesh",
      ),
      version: "V3",
    };
    const adapterHash = resolveScriptHash(adapterScript.code, "V3");
    if (adapterHash !== record.adapter.hash) {
      throw new Error(
        `the rebuilt adapter hashes to ${adapterHash}, the record names ` +
          `${record.adapter.hash}: re-run the venue deploy`,
      );
    }
    // The delegate is the logic the adapter *forwards* to, and it is what
    // decides where a position may go - so it is rebuilt from the deployment's
    // own parameters and checked against the hash the record names.
    const delegateScript: PlutusScript = {
      code: applyParamsToScript(
        validatorCode("treasury_venue_delegate.else"),
        [
          mConStr1([record.treasury.walletHash]),
          record.registry.policy,
          SETTINGS_TOKEN_NAME,
          adapterHash,
          [mConStr0([record.order.hash, record.pool.hash, mConStr0([])])],
        ],
        "Mesh",
      ),
      version: "V3",
    };
    const delegateHash = resolveScriptHash(delegateScript.code, "V3");
    if (delegateHash !== record.venueDelegate.hash) {
      throw new Error(
        `the rebuilt delegate hashes to ${delegateHash}, the record names ` +
          `${record.venueDelegate.hash}: re-run the venue deploy`,
      );
    }
    log(
      `Connecting to the Yaci devnet ...\n` +
        `Withdrawing the treasury's position through the adapter ` +
        `${adapterHash.slice(0, 12)}... (delegate ${delegateHash.slice(0, 12)}...)`,
    );

    // ----- the position the order moves -----------------------------------
    checks.scenario("the position the withdrawal moves");
    const lpUnit = `${record.pool.hash}${record.pool.lpName}`;
    const atAdapter = await provider.fetchAddressUTxOs(record.adapter.address);
    const found = atAdapter.find((utxo) =>
      utxo.output.amount.some((asset) => asset.unit === lpUnit),
    );
    if (found === undefined) {
      throw new Error(
        `no position carrying ${lpUnit.slice(0, 20)}... sits at ${record.adapter.address} - ` +
          `run \`venue-order\` (the treasury's deposit) and \`venue-scoop\` first`,
      );
    }
    // The address route reports a `dataHash` beside an inline datum, and MeshJS
    // refuses a UTxO whose `dataHash` is not that datum's hash - so the input is
    // re-read through the transaction route before it is named as a spend.
    const position = await utxoOf(provider, found.input);
    const amount = BigInt(
      position.output.amount.find((asset) => asset.unit === lpUnit)?.quantity ?? "0",
    );
    checks.record(
      "the treasury holds a position at the adapter",
      amount > 0n,
      `${refKey(found.input)} carries ${amount} LP; the position's whole value moves, ` +
        `never the wallet's`,
    );

    // ----- the forced-forward rule's own prerequisite ----------------------
    const nftUnit = `${record.registry.policy}${SETTINGS_TOKEN_NAME}`;
    const registryUtxo = (await provider.fetchAddressUTxOs(record.registry.address)).find(
      (utxo) => utxo.output.amount.some((asset) => asset.unit === nftUnit && asset.quantity === "1"),
    );
    if (registryUtxo === undefined) {
      throw new Error(
        `no registry UTxO carrying the NFT ${nftUnit} at ${record.registry.address} - ` +
          `re-run the venue deploy`,
      );
    }
    const registeredPair = registryMaps(registryUtxo.output.plutusData, adapterHash, delegateHash);
    checks.record(
      "the registry maps the adapter to the venue's delegate",
      registeredPair,
      registeredPair
        ? `registry ${registryUtxo.input.txHash.slice(0, 16)}... -> ` +
          `${adapterHash.slice(0, 12)}... : ${delegateHash.slice(0, 12)}...`
        : `the registry does not pair ${adapterHash.slice(0, 12)}... with ` +
          `${delegateHash.slice(0, 12)}... - run \`venue-register\``,
    );

    // ----- the delegate's reward account, in a transaction of its own ------
    checks.scenario("the delegate's reward account");
    const registered = await registerStakeCredential(provider, funder, delegateHash);
    checks.pass(
      "the delegate's reward account exists, so its withdraw-0 is accepted",
      registered ? "registered by this run" : "already registered",
    );

    // ----- the order's datum ---------------------------------------------
    checks.scenario("the order's datum");
    const orderDatum = withdrawalOrderDatumData({
      ownerKeyHash: funderKeyHashOf(funder),
      adapterAddress: record.adapter.address,
      lpUnit,
      amount,
    });
    checks.pass(
      "the order burns the position's whole LP holding",
      `${amount} LP of ${record.pool.hash.slice(0, 12)}... offered for withdrawal`,
    );

    // ----- the spend, its payer and its collateral -------------------------
    // The delegate admits only the wallet, the adapter and an allow-listed
    // venue as destinations, so the payer's leftover cannot come back as a key
    // address change: it lands in the treasury's wallet, the way the redeem's
    // sweep does. The payer is one *sized* lovelace-only UTxO and never the
    // funder's working capital - see `PAYER_LOVELACE`.
    //
    // The collateral is a different matter: it is only ever spent if this
    // transaction's own phase-2 validation fails, so it is the funder's largest
    // lovelace-only UTxO, offered without a return (`collateralReturn: false`),
    // exactly as the redeem stage gives one. Nothing moves from it on success.
    const spendable = spendableUtxos(await provider.fetchAddressUTxOs(funder.address));
    const coinOnly = (utxo: UTxO): bigint =>
      utxo.output.amount.length === 1 && utxo.output.amount[0]?.unit === "lovelace"
        ? BigInt(utxo.output.amount[0].quantity)
        : 0n;
    /** The largest lovelace-only UTxO, if it is at least collateral-sized. */
    const pickCollateral = (utxos: UTxO[]): UTxO | undefined =>
      utxos
        .filter((utxo) => coinOnly(utxo) >= COLLATERAL_LOVELACE)
        .sort((left, right) => (coinOnly(left) > coinOnly(right) ? -1 : 1))[0];
    /** The small change the order's fee comes out of, if the funder has one. */
    const pickPayer = (utxos: UTxO[], collateral: UTxO | undefined): UTxO | undefined =>
      utxos
        .filter(
          (utxo) =>
            utxo !== collateral && coinOnly(utxo) >= PAYER_LOVELACE && coinOnly(utxo) <= PAYER_CAP,
        )
        .sort((left, right) => (coinOnly(left) < coinOnly(right) ? -1 : 1))[0];

    let funderCoin = spendable;
    let collateralUtxo = pickCollateral(funderCoin);
    let payerUtxo = pickPayer(funderCoin, collateralUtxo);
    if (payerUtxo === undefined) {
      // No coin the right size: split a payer off the largest lovelace-only
      // UTxO rather than offer the builder a UTxO that is too big or too small.
      const source = pickCollateral(funderCoin.filter((utxo) => coinOnly(utxo) >= PAYER_LOVELACE));
      if (source === undefined) {
        throw new Error(
          `the funder holds no lovelace-only UTxO of at least ${PAYER_LOVELACE} lovelace ` +
            `to split the order's payer from`,
        );
      }
      const splitHash = await landTx(
        provider,
        "split the funder's coin into a payer-sized UTxO",
        async () => {
          const builder = await partsBuilder(provider);
          const { tx } = await builder.build(
            [
              output({
                label: "the order's payer",
                address: funder.address,
                value: [{ unit: "lovelace", quantity: PAYER_LOVELACE.toString() }],
              }),
            ],
            { payer: { changeAddress: funder.address, utxos: [source] } },
          );
          return tx;
        },
        [funder],
        log,
      );
      payerUtxo = await utxoOf(provider, { txHash: splitHash, outputIndex: 0 });
      log(
        `  split ${coinOnly(source)} lovelace into a ${PAYER_LOVELACE} payer ` +
          `(${payerUtxo.input.txHash.slice(0, 16)}...) and change`,
      );
      funderCoin = spendableUtxos(await provider.fetchAddressUTxOs(funder.address));
      collateralUtxo = pickCollateral(funderCoin);
    }
    if (collateralUtxo === undefined || payerUtxo === undefined) {
      throw new Error(
        `the funder holds no lovelace-only UTxO of at least ${COLLATERAL_LOVELACE} lovelace ` +
          `to be the collateral, or none of ${PAYER_LOVELACE}..${PAYER_CAP} to pay the order's fee`,
      );
    }

    // The position's whole value moves to the order script: on a withdrawal the
    // scooper pays the pair back *and* takes its protocol fee out of the
    // order's ADA, so the order has to carry the position's ADA as well as its
    // LP - plus the coin its own output needs beyond that (see
    // `ORDER_COIN_MARGIN`).
    const orderValue: Asset[] = position.output.amount.map((asset) =>
      asset.unit === "lovelace"
        ? { unit: "lovelace", quantity: (BigInt(asset.quantity) + ORDER_COIN_MARGIN).toString() }
        : { ...asset },
    );

    /** The parts of the spend, aimed at `destination`. */
    const orderParts = (destination: string): PartsInput =>
      [
        // The adapter only runs while its registered delegate's withdraw-0
        // does: the delegation check is why the exit needs the registry entry.
        ...authorizationParts(scriptCred(delegateHash), { scriptCbor: delegateScript.code }),
        referenceInput({ utxo: registryUtxo }),
        spend.plutus({
          utxo: position,
          script: adapterScript,
          redeemer: { data: mConStr0([]) },
        }),
        output({
          address: destination,
          value: orderValue,
          datum: { type: "inline", data: orderDatum },
        }),
        collateral({ utxo: collateralUtxo }),
      ] as PartsInput;

    const buildOrder = async (destination: string): Promise<string> => {
      const builder = await partsBuilder(provider);
      const { tx } = await builder.build(orderParts(destination), {
        // The change address is the treasury's *wallet*, not the funder: the
        // delegate admits no key address among the outputs, and the wallet is
        // one of the three it does admit. The builder still sizes this change
        // output properly, which `sendAllTo` would not - it would drain the
        // payer into whatever it was given and refuse a sub-min-UTxO result.
        payer: { changeAddress: record.treasury.walletAddress, utxos: [payerUtxo] },
        topUpCollateral: false,
        collateralReturn: false,
      });
      return tx;
    };

    // ----- the treasury's action: submit the withdrawal order -------------
    checks.scenario("the treasury submits the withdrawal order");
    const orderHash = await landTx(
      provider,
      "submit the withdrawal order to the venue's order script",
      async () => buildOrder(record.order.address),
      [funder],
      log,
    );
    checks.pass("the withdrawal order was submitted", `${orderHash.slice(0, 16)}...`);

    // ----- what actually landed ------------------------------------------
    checks.scenario("what the order says");
    const orderUtxo = await scriptOutputOf(provider, orderHash, record.order.address);
    if (orderUtxo === undefined) {
      checks.fail(
        "the order is at the order script",
        `the transaction ${orderHash.slice(0, 16)}... has no output at ${record.order.address}`,
      );
    } else {
      const held = orderUtxo.output.amount;
      const lpHeld = BigInt(held.find((asset) => asset.unit === lpUnit)?.quantity ?? "0");
      checks.record(
        "the order holds the position's LP",
        lpHeld === amount,
        `${lpHeld} LP of ${record.pool.hash.slice(0, 12)}... at ` +
          `${record.order.address.slice(0, 24)}...`,
      );

      const decoded = deserializeDatum<Plutus>(orderUtxo.output.plutusData ?? "");
      // destination = fields[3] :: Fixed { address, datum }; the address's
      // payment credential is a `Script` alternative whose single field is the
      // adapter's hash, and the datum option is `InlineDatum(Void)`.
      const destination = node(decoded.fields?.[3]);
      const paymentCredential = node(node(destination.fields?.[0]).fields?.[0]);
      const credentialHash = hex(paymentCredential.fields?.[0]);
      const datumOption = node(destination.fields?.[1]);
      checks.record(
        "the order's destination is the adapter with an inline Void datum",
        alt(paymentCredential) === 1 &&
          credentialHash.toLowerCase() === record.adapter.hash.toLowerCase() &&
          alt(datumOption) === 2 &&
          alt(node(datumOption.fields?.[0])) === 0,
        `credential ${alt(paymentCredential)} ${credentialHash}, datum ` +
          `${alt(datumOption)}(${alt(node(datumOption.fields?.[0]))}) vs adapter ` +
          `${record.adapter.hash}`,
      );

      // details = fields[4] :: Withdrawal { amount } - the third `Order`
      // constructor, where `Deposit` is 2, and the amount is a
      // `SingletonValue`, so a bare `(policy, name, quantity)` triple.
      const details = node(decoded.fields?.[4]);
      const [policyLeg, nameLeg, amountLeg] = (node(details.fields?.[0])).list ?? [];
      const offeredUnit = hex(policyLeg) + hex(nameLeg);
      checks.record(
        "the order's details are a Withdrawal of the position's LP",
        alt(details) === 3 &&
          offeredUnit.toLowerCase() === lpUnit.toLowerCase() &&
          num(amountLeg) === Number(amount),
        `Order alternative ${alt(details)}, ${num(amountLeg)} LP of ${offeredUnit} ` +
          `offered the position's ${amount}`,
      );
    }

    // ----- a refusal with teeth: a position off the allow-list -------------
    checks.scenario("a position moved off the allow-list");
    let failure: unknown;
    try {
      await buildOrder(record.pool.address);
    } catch (err) {
      failure = err;
    }
    if (failure === undefined) {
      checks.fail(
        "moving the position to a script that is not an allow-listed venue is refused",
        `the transaction was ACCEPTED (destination ${record.pool.address})`,
      );
    } else {
      const refusal = attributeRefusal(failure, { hash: delegateHash });
      checks.record(
        "moving the position to a script that is not an allow-listed venue is refused",
        refusal.matched,
        refusal.matched
          ? `treasury_venue_delegate -> validate_position_spend -> destination_allowed ` +
            `(the pool's own script is not in the treasury's venue allow-list)\n` +
            `evaluator:  ${refusal.message} [script ${refusal.script}]`
          : `refused, but NOT by the delegate ${delegateHash}:\n${firstLine(failure)}` +
            `${refusal.script === undefined ? " (no script hash reported)" : ` [script ${refusal.script}]`}`,
      );
    }

    // ----- what this leaves behind ----------------------------------------
    if (orderUtxo === undefined) {
      checks.fail("the withdrawal order is recorded", "there is no order UTxO to record");
    } else {
      const at = await chainNowMs(provider);
      recordWithdrawalOrder({
        tx: orderHash,
        utxo: orderUtxo.input,
        amount,
        lpUnit,
        destination: record.adapter.address,
        venue: record.order.hash,
        atMs: at,
      });
      checks.pass(
        "the withdrawal order is recorded",
        `withdrawalOrder = { tx: ${orderHash.slice(0, 16)}..., amount: ${amount} LP, ` +
          `destination: the adapter, at: ${new Date(at).toISOString()} }`,
      );
    }

    return { flow: "venue-withdraw", checks: checks.checks };
  } catch (err) {
    return { flow: "venue-withdraw", checks: checks.checks, error: describeError(err) };
  }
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
    const openedAt = await chainNowMs(provider);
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
      await devnetSlotConfig(provider),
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
    const withFeeTerms = (parts: PartsInput): PartEntry[] => [
      ...(parts as readonly PartEntry[]),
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
  // Two orders, one script: the deposit is what the flow has always submitted,
  // and `--withdrawal` is the exit's other half. The flag is explicit because
  // the two spend different UTxOs (the wallet, then the position) and read
  // different prerequisites.
  const report = process.argv.includes("--withdrawal")
    ? await runVenueOrderWithdrawal()
    : await runVenueOrder();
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

export type { Deployment, WithdrawalOrder };
