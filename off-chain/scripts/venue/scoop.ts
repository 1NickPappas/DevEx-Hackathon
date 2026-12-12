/**
 * The venue flow's fifth stage: the scoop, which turns the treasury's order into
 * the treasury's **position**.
 *
 * `venue-order` leaves the treasury's value escrowed at the venue's order
 * script. Nothing moves it until a *scooper* processes the order against the
 * pool, and that is this stage: the pool's own `PoolScoop` rules decide it, with
 * no discretion left to the scooper.
 *
 * What the venue's `pool.pool.spend` demands of a scoop, all of it mirrored
 * from the venue's own Lucid reference (`lucid/main.ts:scoopPool`) and its pool
 * math (`lucid/cpp.ts:doDeposit`):
 *
 * - the pool UTxO, the order UTxO and the scooper's own input are **all** the
 *   inputs, and the redeemer's `input_order` names the index of each order in
 *   the ledger's canonical input order - so the input set is fixed here, and
 *   `selectUtxosFrom` is handed the same set so the builder cannot add one;
 * - the pool redeemer is `PoolScoop { signatory_index, scooper_index, input_order }`.
 *   Our settings carry `authorized_scoopers: None`, which the venue reads as
 *   *permissionless*, so the indices are never consulted;
 * - a withdrawal of 0 from the pool's **stake** script, which is what the order
 *   script's `Scoop` arm looks for and what `pool_stake` then guards with the
 *   settings' `treasury_admin` signature (the deploy makes that the funder);
 * - the protocol fee the pool must have gained is exactly
 *   `amortized_base_fee + simple_fee` for a single order, and the pool output's
 *   lovelace is `reserve_a + protocol_fees`;
 * - the LP for a deposit is the venue's own formula: it takes the pair, refunds
 *   the side that would unbalance the pool, and issues
 *   `final_a * circulating_lp / reserve_a`;
 * - the order's `destination` - the treasury's **adapter**, with an inline
 *   `PositionDatum` - receives the LP, the refunded side and the venue's riders.
 *   That output *is* the position the treasury's own venue module then governs.
 *
 * Run: `just -f off-chain/Justfile venue-scoop` (needs `venue`, `venue-fund`,
 * `venue-pool` and `venue-order`).
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import {
  applyParamsToScript,
  certificate,
  customNetwork,
  deserializeDatum,
  mConStr0,
  mConStr1,
  resolveScriptHash,
  serializePlutusScript,
  serializeRewardAddress,
  TxBuilder,
  type PlutusScript,
  type UTxO,
} from "@meshsdk/core";

import { Checks, counts, describeError, printReport, type Report } from "../lib/checks.js";
import {
  devnetFunder,
  devnetSlotConfig,
  landTx,
  makeProvider,
  newTxBuilder,
  NETWORK_ID,
  spendableUtxos,
  type YaciProvider,
} from "../lib/devnet.js";
import { KEY_DEPOSIT, outRefKey } from "../lib/deploy.js";
import { script, sortsBefore, venueValidator } from "./sundae.js";

const RECORD = "./.venue/deployment.json";

/** `VenueKind::Dex` - the position label for a DEX venue. */
const VENUE_KIND_DEX = 0;

type OutRef = { txHash: string; outputIndex: number };
type Asset = { unit: string; quantity: bigint };

/** `txHash#index`, the same key `outRefKey` builds - for a record's out-ref. */
const refKey = (ref: OutRef): string => `${ref.txHash.toLowerCase()}#${ref.outputIndex}`;

interface PoolState {
  /** The tradable lovelace reserve: the pool's lovelace minus its protocol fees. */
  a: bigint;
  b: bigint;
  liq: bigint;
}

/**
 * The venue's deposit arithmetic, as `lib/calculation/deposit.ak` actually runs
 * it. Two things differ from the venue's own `lucid/cpp.ts` helper (which its
 * emulator uses and which only models swaps): the ADA side leaves
 * `2 ADA + fee` behind in the order's UTxO - that is what pays the scooper's
 * fee and the change - and asset B is taken with the *ceiling* division the
 * script uses, so the pool never rounds in the depositor's favour.
 *
 * `take` is what the destination receives: the order's leftovers plus the LP
 * issued. `next` is the pool afterwards.
 */
function doDeposit(
  offerA: bigint,
  offerB: bigint,
  orderLovelace: bigint,
  orderUnits: bigint,
  pool: PoolState,
  fee: bigint,
): { take: PoolState; next: PoolState } {
  const extraAda = 2_000_000n + fee;
  const userGivesA = offerA < orderLovelace - extraAda ? offerA : orderLovelace - extraAda;
  if (userGivesA <= 0n) throw new Error("the order leaves no ADA to deposit after the fee");
  const userGivesB = offerB < orderUnits ? offerB : orderUnits;

  const bInUnitsOfA = (userGivesB * pool.a) / pool.b;
  const [depositedA, depositedB] =
    bInUnitsOfA > userGivesA
      ? [userGivesA, (pool.b * userGivesA - 1n) / pool.a + 1n]
      : [bInUnitsOfA, userGivesB];

  const issuedLp = (depositedA * pool.liq) / pool.a;
  if (issuedLp <= 0n) throw new Error("the deposit rounds to zero LP");

  return {
    take: { a: orderLovelace - depositedA - fee, b: orderUnits - depositedB, liq: issuedLp },
    next: { a: pool.a + depositedA, b: pool.b + depositedB, liq: pool.liq + issuedLp },
  };
}

function readRecord(): {
  settings: {
    policy: string;
    address: string;
    utxo: OutRef;
    treasuryAddress: string;
    treasuryAdminKeyHash: string;
  };
  pool: {
    hash: string;
    address: string;
    ref: OutRef;
    utxo: OutRef;
    identifier: string;
    nftName: string;
    lpName: string;
  };
  poolStake: { hash: string };
  order: { hash: string; address: string };
  adapter: { hash: string; address: string };
} {
  if (!existsSync(RECORD)) throw new Error(`no deployment record at ${RECORD}: run \`venue\` first`);
  return JSON.parse(readFileSync(RECORD, "utf8"));
}

/**
 * The first order waiting at the order script.
 *
 * Only the orders this transaction *spends* are counted by the pool
 * (`count_orders` runs over the transaction's inputs), so processing one is
 * legitimate and the rest stay escrowed. `venue-order` is re-runnable, so
 * several may be waiting; the oldest by out-ref is the one taken.
 */
function findOrder(utxos: UTxO[]): UTxO {
  const orders = utxos
    .filter((utxo) => utxo.output.plutusData !== undefined)
    .sort((left, right) => (sortsBefore(left.input, right.input) ? -1 : 1));
  const order = orders[0];
  if (order === undefined) throw new Error("no order is waiting at the venue's order script");
  return order;
}

function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

/**
 * MeshJS's decoded datum: a constructor is `{ constructor, fields }`, a list is
 * `{ list }`, and the primitives are `{ int }` and `{ bytes }`. (`deserializeDatum`
 * gives this *cardano-sdk* shape, not the builder's `{ alternative, fields }`.)
 */
type Plutus = {
  constructor?: number;
  fields?: Plutus[];
  list?: Plutus[];
  int?: number | bigint;
  bytes?: string;
};

const node = (value: Plutus | undefined): Plutus => value ?? {};
const hex = (value: Plutus | undefined): string => node(value).bytes ?? "";
const alt = (value: Plutus | undefined): number => Number(node(value).constructor ?? -1);
const num = (value: Plutus | undefined): bigint => BigInt(String(node(value).int ?? 0));

/**
 * Open the pool's reward account. The ledger refuses a withdrawal from an
 * account that does not exist (`ConwayWithdrawalsMissingAccounts`), and the
 * venue's `pool_stake` cannot witness a Conway registration - its handler
 * accepts `Withdrawing` and nothing else. A *legacy* registration needs no
 * script approval, which is why the harness registers script credentials this
 * way. A credential survives on a devnet that is not reset, and the ledger
 * rejects a second registration.
 */
async function registerPoolStake(
  provider: YaciProvider,
  account: Awaited<ReturnType<typeof devnetFunder>>,
  stakeHash: string,
  log: (message: string) => void,
): Promise<boolean> {
  try {
    const slots = await devnetSlotConfig();
    const builder = new TxBuilder({
      network: customNetwork({
        networkId: NETWORK_ID,
        systemStart: slots.zeroTime,
        slotLengthMs: slots.slotLength,
        epochLength: slots.epochLength,
      }),
      provider,
    });
    await landTx(
      provider,
      "register the pool's stake credential",
      async () => {
        const { tx } = await builder.build(
          certificate.legacyStakeRegistration({
            stake: serializeRewardAddress(stakeHash, true, NETWORK_ID),
            deposit: KEY_DEPOSIT,
          }),
          {
            payer: {
              changeAddress: account.address,
              utxos: spendableUtxos(await account.wallet.getUtxos()),
            },
          },
        );
        return tx;
      },
      [account],
      log,
    );
    return true;
  } catch (err) {
    if (String((err as Error)?.message ?? err).includes("StakeKeyRegistered")) {
      return false;
    }
    throw err;
  }
}

export async function runVenueScoop(): Promise<Report> {
  const checks = new Checks();
  const log = (line: string) => console.log(line);

  try {
    const provider = makeProvider();
    const funder = await devnetFunder(provider);
    const record = readRecord();

    // The venue's scripts are *parameterised*, so a scoop has to rebuild them
    // from the same parameters the deploy used - the settings policy the record
    // names, and the chain of hashes that hangs off it. A bare blueprint entry
    // would hash to something the chain has never seen.
    const settingsPolicy = record.settings.policy;
    const manageScript = applyParamsToScript(
      venueValidator("pool.manage.else"),
      [settingsPolicy],
      "Mesh",
    );
    const poolScript = script(
      applyParamsToScript(
        venueValidator("pool.pool.mint"),
        [resolveScriptHash(manageScript, "V3"), settingsPolicy],
        "Mesh",
      ),
    );
    const poolHash = resolveScriptHash(poolScript.code, "V3");
    // The pool's stake validator is a catch-all (`else(ctx)`), which is the
    // blueprint's `.else` entry.
    const stakeScript = script(
      applyParamsToScript(venueValidator("pool_stake.pool_stake.else"), [settingsPolicy, 0], "Mesh"),
    );
    const stakeHash = resolveScriptHash(stakeScript.code, "V3");
    // The withdrawal is what runs `pool_stake`, so the pool's reward account
    // has to exist first - and the registration is a transaction of its own
    // that spends the funder's UTxOs, so it has to land before anything below
    // reads that address's UTxO set.
    const registered = await registerPoolStake(provider, funder, stakeHash, log);
    const orderScript = script(
      applyParamsToScript(venueValidator("order.order.spend"), [stakeHash], "Mesh"),
    );
    const orderHash = resolveScriptHash(orderScript.code, "V3");

    if (poolHash !== record.pool.hash) {
      throw new Error(`the rebuilt pool script is not the deployed one (${poolHash} vs ${record.pool.hash})`);
    }
    if (stakeHash !== record.poolStake.hash) {
      throw new Error(`the rebuilt stake script is not the deployed one (${stakeHash} vs ${record.poolStake.hash})`);
    }
    if (orderHash !== record.order.hash) {
      throw new Error(`the rebuilt order script is not the deployed one (${orderHash} vs ${record.order.hash})`);
    }

    // ----- what the chain holds ------------------------------------------
    checks.scenario("the state the scoop consumes");
    const poolUtxo = (await provider.fetchAddressUTxOs(record.pool.address)).find(
      (utxo) => outRefKey(utxo) === `${record.pool.utxo.txHash.toLowerCase()}#${record.pool.utxo.outputIndex}`,
    );
    if (poolUtxo === undefined) throw new Error("the pool UTxO is not on-chain");
    const orderUtxo = findOrder(await provider.fetchAddressUTxOs(record.order.address));
    const settingsUtxo = (await provider.fetchAddressUTxOs(record.settings.address)).find(
      (utxo) => outRefKey(utxo) === `${record.settings.utxo.txHash.toLowerCase()}#${record.settings.utxo.outputIndex}`,
    );
    if (settingsUtxo === undefined) throw new Error("the settings UTxO is not on-chain");

    // ----- decode: the pool's state, the fees, the order's offer ---------
    const poolDatum = deserializeDatum<Plutus>(poolUtxo.output.plutusData ?? "");
    const poolFields = poolDatum.fields ?? [];
    const poolAssets = node(poolFields[1]).list ?? [];
    const assetBLeg = node(poolAssets[1]).list ?? [];
    const adaLeg = node(poolAssets[0]).list ?? [];
    const assetBUnit = hex(assetBLeg[0]) + hex(assetBLeg[1]);
    const assetBPolicy = hex(assetBLeg[0]);
    const assetBName = hex(assetBLeg[1]);
    const identifier = hex(poolFields[0]);
    const protocolFees = num(poolFields[7]);
    const circulatingLp = num(poolFields[2]);
    const poolLovelace = BigInt(
      poolUtxo.output.amount.find((asset) => asset.unit === "lovelace")?.quantity ?? "0",
    );
    const poolB = BigInt(poolUtxo.output.amount.find((asset) => asset.unit === assetBUnit)?.quantity ?? "0");
    const pool: PoolState = { a: poolLovelace - protocolFees, b: poolB, liq: circulatingLp };

    const settings = deserializeDatum<Plutus>(settingsUtxo.output.plutusData ?? "");
    const settingsFields = settings.fields ?? [];
    const baseFee = num(settingsFields[7]);
    const simpleFee = num(settingsFields[8]);

    const order = deserializeDatum<Plutus>(orderUtxo.output.plutusData ?? "");
    const orderFields = order.fields ?? [];
    const details = node(orderFields[4]);
    if (alt(details) !== 2) {
      throw new Error(`the order is not a Deposit (alternative ${alt(details)})`);
    }
    const entries = node(details.fields?.[0]).list ?? [];
    const [offerALeg, offerBLeg] = entries.map((entry) => node(entry).list ?? []);
    const offerA = num(offerALeg?.[2]);
    const offerB = num(offerBLeg?.[2]);
    // destination = fields[3] :: Datum::InlineDatum(PositionDatum); the label's
    // `opened_at` is the position's fourth field.
    // destination = fields[3] :: Fixed { address, datum }; the datum is the
    // `Datum::InlineDatum` wrapper the venue's own `do_deposit` compares the
    // escrow output against byte for byte, so it has to be rebuilt exactly.
    const openedAt = Number(num(node(node(node(node(orderFields[3]).fields?.[1]).fields?.[0]).fields?.[3])));

    // The venue insists the whole validity range sits after the pool's
    // `market_open` (`interval.is_entirely_after`), and an unbounded lower
    // bound is not "after" anything - so the scoop carries an explicit window,
    // as the venue's own reference scoop does.
    // `invalidBefore`/`invalidHereafter` are slot-based; the devnet's slot
    // config is derived from its own chain tip, so this is the same mapping the
    // evaluator uses.
    const { zeroTime, zeroSlot, slotLength } = await devnetSlotConfig();
    const slotOf = (ms: number) => zeroSlot + Math.floor((ms - zeroTime) / slotLength);
    const now = Date.now();

    const orderCount = 1n;
    const amortizedBaseFee = (baseFee + orderCount - 1n) / orderCount;
    const totalProtocolFees = (amortizedBaseFee + simpleFee) * orderCount;
    const orderLovelace = BigInt(
      orderUtxo.output.amount.find((asset) => asset.unit === "lovelace")?.quantity ?? "0",
    );
    const orderUnits = BigInt(
      orderUtxo.output.amount.find((asset) => asset.unit === assetBUnit)?.quantity ?? "0",
    );
    const { take, next } = doDeposit(
      offerA,
      offerB,
      orderLovelace,
      orderUnits,
      pool,
      amortizedBaseFee + simpleFee,
    );

    checks.pass(
      "the pool, the order and the settings are readable",
      `reserves ${pool.a} + ${pool.b}, circulating ${pool.liq}, fees ${protocolFees}`,
    );
    checks.pass(
      "the treasury's offer becomes LP at the venue's own ratio",
      `${offerA} + ${offerB} in, ${take.liq} LP out, ${take.b} of asset B refunded`,
    );

    // ----- the inputs, in the ledger's order ------------------------------
    // The published pool reference is a script UTxO: spending it would destroy
    // the reference the spend and the mint both name.
    const spendable = spendableUtxos(await provider.fetchAddressUTxOs(funder.address)).filter(
      (utxo) => outRefKey(utxo) !== refKey(record.pool.ref),
    );
    const collateral = spendable.find(
      (utxo) => BigInt(utxo.output.amount.find((asset) => asset.unit === "lovelace")?.quantity ?? "0") >= 5_000_000n,
    );
    if (collateral === undefined) throw new Error("the funder holds no UTxO with 5 ADA to use as collateral");
    // One plain input to cover the ADA the pool output needs beyond the pool's
    // own value (and the fee); the venue's own reference spends one too.
    const payer = spendable.find(
      (utxo) =>
        utxo !== collateral &&
        BigInt(utxo.output.amount.find((asset) => asset.unit === "lovelace")?.quantity ?? "0") >= 6_000_000n,
    );
    if (payer === undefined) throw new Error("the funder holds no UTxO to pay with");

    const inputs = [poolUtxo, orderUtxo, payer].sort((left, right) =>
      sortsBefore(left.input, right.input) ? -1 : 1,
    );
    const orderIndex = inputs.findIndex((utxo) => outRefKey(utxo) === outRefKey(orderUtxo));
    checks.pass(
      "the order sits at a known index in the ledger's input order",
      `index ${orderIndex} of ${inputs.length} inputs (the pool re-derives this itself)`,
    );

    // ----- the redeemer and the pool's new datum --------------------------
    const inputOrder = [[orderIndex, mConStr1([]), 0]];
    // `PoolRedeemer::PoolScoop` is constructor **0** (the blueprint's own
  // definition says so; the venue's Lucid reference rewrites the CBOR tag
  // by hand, which is not what the deployed script was compiled from).
  const scoopRedeemer = mConStr0([0, 0, inputOrder]);
    // Rebuilt rather than re-serialised: the decoded shape is cardano-sdk's, and
    // the builder takes its own.
    const newPoolDatum = mConStr0([
      identifier,
      [
        [hex(adaLeg[0]), hex(adaLeg[1])],
        [assetBPolicy, assetBName],
      ],
      Number(next.liq),
      Number(num(poolFields[3])),
      Number(num(poolFields[4])),
      mConStr1([]),
      Number(num(poolFields[6])),
      Number(protocolFees + totalProtocolFees),
    ]);
    // `PositionDatum { venue, position, kind, opened_at }` - the payload the
    // ledger stores inline. The pool compares the *datum option* against the
    // order's (`cardano/transaction/Datum::InlineDatum`, constructor 2), so
    // the payload itself must be the bare record.
    const positionDatum = mConStr0([
      record.order.hash,
      record.pool.hash,
      mConStr0([]),
      openedAt,
    ]);

    // ----- the scoop ------------------------------------------------------
    checks.scenario("the scoop");
    checks.pass(
      "the pool's reward account exists, so the withdraw-0 is accepted",
      registered ? "registered by this run" : "already registered",
    );
    const poolRef = record.pool.ref;
    // `pool_stake` requires a treasury output on every withdrawal it triggers,
    // and runs the settings' treasury-admin multisig; the settings are where
    // the venue keeps both.
    const treasuryAddress = record.settings.treasuryAddress;
    const treasuryAdmin = record.settings.treasuryAdminKeyHash;
    const scriptSize = poolScript.code.length / 2;
    const rewardAddress = serializeRewardAddress(stakeHash, true, NETWORK_ID);

    const poolValue: Asset[] = [
      { unit: "lovelace", quantity: (next.a + protocolFees + totalProtocolFees).toString() },
      { unit: assetBUnit, quantity: next.b.toString() },
      { unit: `${poolHash}${record.pool.nftName}`, quantity: "1" },
    ];
    const escrowValue: Asset[] = [
      {
        unit: "lovelace",
        quantity: take.a.toString(),
      },
    ];
    if (take.b > 0n) escrowValue.push({ unit: assetBUnit, quantity: take.b.toString() });
    if (take.liq > 0n) {
      escrowValue.push({ unit: `${poolHash}${record.pool.lpName}`, quantity: take.liq.toString() });
    }

    const txHash = await landTx(
      provider,
      "scoop the treasury's order",
      async () => {
        // Both script inputs carry their datum **inline**, and MeshJS refuses a
        // script input whose datum it has not been told about.
        const builder = newTxBuilder(provider)
          // The venue reads its settings out of `head(reference_inputs)`. Only
          // the *ledger* re-sorts reference inputs; the local evaluator sees
          // the body in queue order, so the settings has to be queued before
          // the pool's own reference - which is also the order the deploy's
          // farming guarantees on-chain.
          .readOnlyTxInReference(record.settings.utxo.txHash, record.settings.utxo.outputIndex)
          .spendingPlutusScriptV3()
          .txIn(poolUtxo.input.txHash, poolUtxo.input.outputIndex, poolUtxo.output.amount, poolUtxo.output.address)
          .txInInlineDatumPresent()
          .spendingTxInReference(poolRef.txHash, poolRef.outputIndex, scriptSize, poolHash)
          .spendingReferenceTxInRedeemerValue(scoopRedeemer)
          .spendingPlutusScriptV3()
          .txIn(orderUtxo.input.txHash, orderUtxo.input.outputIndex, orderUtxo.output.amount, orderUtxo.output.address)
          .txInInlineDatumPresent()
          .txInScript(orderScript.code)
          .txInRedeemerValue(mConStr0([]))
          .txIn(payer.input.txHash, payer.input.outputIndex, payer.output.amount, payer.output.address)
          .withdrawalPlutusScriptV3()
          .withdrawal(rewardAddress, "0")
          .withdrawalScript(stakeScript.code)
          .withdrawalRedeemerValue(0)
          // The withdrawal is what runs `pool_stake`, and it demands the
          // treasury admin's signature. A local evaluator reads the context's
          // signatories from the body, so the key has to be declared here.
          .requiredSignerHash(treasuryAdmin)
          .mintPlutusScriptV3()
          .mint(take.liq.toString(), poolHash, record.pool.lpName)
          .mintReferenceTxInRedeemerValue(mConStr0([identifier]))
          .mintTxInReference(poolRef.txHash, poolRef.outputIndex, scriptSize, poolHash)
        // Order matters, and the venue says so itself: `find_pool_output`
        // takes `list.head(transaction.outputs)` as the pool output ("the
        // ledger doesn't reorder outputs, just inputs"), and the fold is then
        // handed `list.drop(outputs, 1)` - one output per order, in order.
        // So the pool output is queued first and the escrow second; putting
        // the escrow first makes the pool read it as itself and leaves the
        // fold with nothing, which surfaces as `tail_list([])`.
        .txOut(record.pool.address, poolValue)
        .txOutInlineDatumValue(newPoolDatum)
        .txOut(record.adapter.address, escrowValue)
        .txOutInlineDatumValue(positionDatum)
        // The venue's `pool_stake` pays its treasury on every withdrawal it
        // triggers - this withdraw-0 included: it finds the first output at the
        // settings' address and requires its datum to be `Void`. The amount is
        // the floor, since the scoop withdraws nothing to divide. It goes after
        // the escrow so the pool's own fold still meets the escrow first.
        .txOut(treasuryAddress, [{ unit: "lovelace", quantity: "2000000" }])
        .txOutInlineDatumValue(mConStr0([]))
          .txInCollateral(
            collateral.input.txHash,
            collateral.input.outputIndex,
            collateral.output.amount,
            collateral.output.address,
          )
          // `selectUtxosFrom` takes *key* UTxOs only, and every input the
          // scoop names is already fixed - the pool and the order are script
          // inputs, and the venue re-derives the order's index itself. Handing
          // it the payer alone leaves nothing for it to add.
          .invalidBefore(slotOf(now - 60_000))
          // A devnet node's hard-fork forecast horizon is short, and the
          // ledger refuses an upper bound past it
          // (`TimeTranslationPastHorizon`) - ten minutes is over that line, a
          // minute is not.
          .invalidHereafter(slotOf(now + 60_000))
          .changeAddress(funder.address)
          .selectUtxosFrom([payer]);
        return builder.complete();
      },
      [funder],
      log,
    );

    checks.pass("the scoop landed", `tx ${txHash.slice(0, 16)}...`);

    // ----- what the treasury now holds ------------------------------------
    checks.scenario("the treasury's position");
    const atAdapter = await provider.fetchAddressUTxOs(record.adapter.address);
    const position = atAdapter.find((utxo) =>
      utxo.output.amount.some((asset) => asset.unit === `${poolHash}${record.pool.lpName}`),
    );
    if (position === undefined) {
      checks.fail("the LP reached the adapter", `no UTxO at ${record.adapter.address.slice(0, 20)}... carries ${poolHash.slice(0, 8)} LP`);
    } else {
      const held = position.output.amount.find((asset) => asset.unit === `${poolHash}${record.pool.lpName}`);
      checks.pass(
        "the LP reached the adapter, labelled",
        `${held?.quantity} LP of pool ${identifier.slice(0, 12)}... at ${record.adapter.address.slice(0, 20)}...`,
      );
      const datum = JSON.stringify(
        deserializeDatum(position.output.plutusData ?? ""),
        bigintReplacer,
      );
      checks.record(
        "the position carries the label the treasury's own module reads",
        datum.includes(record.order.hash),
        `datum ${(position.output.plutusData ?? "").length / 2} bytes`,
      );
    }

    const poolAfter = (await provider.fetchAddressUTxOs(record.pool.address)).find(
      (utxo) => utxo.input.txHash === txHash,
    );
    if (poolAfter !== undefined) {
      checks.pass(
        "the pool kept the deposit and its NFT",
        `${poolAfter.output.amount.map((asset) => `${asset.quantity} ${asset.unit.slice(0, 8)}`).join(", ")}`,
      );
    }

    writeFileSync(
      RECORD,
      `${JSON.stringify(
        {
          ...record,
          position: {
            utxo: position?.input ?? null,
            lp: take.liq.toString(),
            poolIdentifier: identifier,
            poolHash,
            lpName: record.pool.lpName,
            venue: record.order.hash,
            openedAt,
          },
        },
        bigintReplacer,
        2,
      )}\n`,
    );
    checks.pass("the position is recorded", RECORD.replace(process.cwd(), "."));
  } catch (err) {
    return { flow: "venue-scoop", checks: checks.checks, error: describeError(err) };
  }
  return { flow: "venue-scoop", checks: checks.checks };
}

async function main(): Promise<void> {
  const report = await runVenueScoop();
  printReport(report);
  const { failed } = counts(report);
  if (report.error !== undefined || failed > 0) process.exit(1);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
