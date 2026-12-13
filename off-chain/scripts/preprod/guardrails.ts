/**
 * The guardrail demo, on preprod, against the treasury that is already deployed.
 *
 * This is the preprod counterpart to `scripts/treasury/assemble.ts`: where the
 * devnet flow *deploys* a wallet with six bounds and drives each one out of
 * bounds, this flow deploys nothing and proves the **live flagship treasury**'s
 * bounds on the public chain.
 *
 * It reads the deployment back off the chain - the wallet's UTxO and the
 * `WalletDatum` it carries, its reference scripts, the M-of-N config instance
 * and the governed fee terms - and **rebuilds every bound's parameters** so the
 * rebuilt scripts hash to exactly the script hashes the datum names
 * (`adoptTreasury` does the hash-for-hash check and refuses to proceed on a
 * mismatch). Nothing here is taken on trust from `.env`: only the operator keys
 * and the deployment's own constants come from the environment, and the chain
 * decides whether they reproduce the deployment.
 *
 * One run then does, from a single snapshot of the wallet's state:
 *
 *   1. **The allowed rebalance** - the treasury pays the allow-listed operator
 *      an amount inside its ADA epoch cap, re-creates the wallet at the same
 *      address with its accumulator charged, and pays the governed beneficiary a
 *      service fee **inside** the community's rate. Built first, submitted only
 *      with `--submit`.
 *   2. **Three refusals, each built from that same transaction by changing
 *      exactly one thing** - the recipient (against the recipient allow-list),
 *      the amount (against the ADA epoch cap) and the fee (against the
 *      service-fee rate cap). Each is refused and attributed to the bound that
 *      refused it: its script hash, and the ledger's own error line.
 *   3. **The fee charge**, recorded off the accepted transaction's own output:
 *      the amount, the governed rate it was measured against, and the tx hash.
 *
 * A refusal is a local script evaluation, never a submission, so it costs
 * nothing; only the accepted spend is submitted, and a refusal that fails (the
 * transaction is *accepted*) is recorded as a failed check, not a silent pass.
 *
 *   just -f off-chain/Justfile preprod-guardrails             # build only
 *   just -f off-chain/Justfile preprod-guardrails --evaluate  # …and ask the port's own evaluator too
 *   just -f off-chain/Justfile preprod-guardrails --submit    # build, send, and read the result back
 *
 * The seam decides the chain, exactly as it does for the other preprod scripts:
 * with `INDEXER_URL` blank this is preprod and the flagship; pointed at a local
 * devnet it proves that deployment instead, and says so - it deploys nothing
 * either way.
 *
 * See docs/preprod.md (the Demeter seam) and .agents/standards.md.
 */

import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import {
  type Asset,
  customNetwork,
  deserializeAddress,
  MeshWallet,
  type PartsInput,
  output,
  pubKeyAddress,
  referenceInput,
  resolveScriptHash,
  resolveTxHash,
  serializeAddressObj,
  stringToHex,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";
import { deserializeTx } from "@meshsdk/core-cst";
import { feeCapScript } from "@contracts-library/meshjs";

import {
  decodeSettingsDatum,
  decodeTreasurySettings,
  decodeWalletSpenders,
} from "../lib/chain-recover.js";
import { Checks, counts, describeError, printReport, type Report } from "../lib/checks.js";
import {
  adoptTreasury,
  type Bound,
  type BoundContext,
  capPeriodWindow,
  type DaoConfig,
  type DeployedTreasury,
  outRefKey,
  periodEnd,
  subtractAssets,
  walletDatumFor,
  walletStateOf,
  type WalletState,
  WALLET_TOKEN_NAME,
} from "../lib/deploy.js";
import {
  type Account,
  chainNowMs,
  confirmedUtxo,
  devnetEpochMs,
  devnetFunder,
  devnetSlotConfig,
  makeProvider,
  NETWORK_ID,
  NETWORK_NAME,
  ON_DEVNET,
  spendableUtxos,
  STORE_URL,
  waitForTx,
  type YaciProvider,
} from "../lib/devnet.js";
import { ALWAYS_TRUE } from "../lib/fixtures.js";
import { attributeRefusal, firstLine, type RefusalExpectation } from "../lib/refusal.js";
import { readEnv, recordPrefix } from "../lib/treasury-env.js";
import { walletSpendPartsWithReferences } from "../treasury/assemble.js";

const ADA = 1_000_000n;

/**
 * The flagship's configuration, exactly as `scripts/demo/boot.ts` deployed it.
 *
 * These are *constants*, not choices: `adoptTreasury` rebuilds each bound from
 * them and compares the hashes against the wallet datum the chain holds, so a
 * drift here does not silently prove a different bound - it returns null and
 * this run stops saying the deployment could not be reproduced.
 */
const FLAGSHIP_THRESHOLD = 3;
const ADA_CAP = 100n * ADA;
const TOKEN_CAP = 1_000;
const FEE_BPS = 200;
const APPLY_DELAY_SECS = 3_600;
const TX_FEE_CAP = 5_000_000n;
const TOKEN_NAME = stringToHex("demo");

/**
 * The service fee the accepted rebalance charges, in lovelace.
 *
 * One ADA: comfortably above the smallest output the ledger accepts, and the
 * charge the rate cap is then asserted against. The rate cap bounds a charge at
 * `rate_bps` of what moved, so the *payout* follows from the charge - at the
 * community's 200 bps a 1 ADA charge needs 49 ADA of payout, which is why the
 * rebalance moves 50 ADA rather than a token amount (a fee below one output's
 * own min-UTxO cannot exist at all).
 */
const SERVICE_FEE = 1_000_000n;

/** A key hash no deployment's allow-list can name: the unapproved recipient. */
const UNAPPROVED_KEY_HASH = "11".repeat(28);

/** Lovelace the wallet's continuation output must keep, above its tokens' floor. */
const CONTINUATION_FLOOR = 5_000_000n;

const SUBMIT = process.argv.includes("--submit");
/** Ask the chain's own evaluator about the accepted transaction before sending it. */
const EVALUATE = process.argv.includes("--evaluate");
/** How long the chain is given to show a submitted transaction in a block. */
const CONFIRM_MS = 900_000;

/** Where the signed accepted transaction is left, for whoever wants to send it. */
const OUT_PATH = resolve(process.cwd(), ".preprod-guardrails.cbor");

/**
 * How long the accepted transaction stays valid, in milliseconds.
 *
 * `capPeriodWindow`'s own default is 30 s, which is right on a devnet that
 * produces a block the moment one is offered and wrong on a public testnet: a
 * transaction that misses a block or two simply expires, and a 30 s window gave
 * preprod about one block to include it in - the first run of this flow was
 * accepted by the node and then quietly expired. Half an hour leaves it many
 * blocks, and the window is still clamped to the end of the cap period it is
 * charged to, so it can never straddle the boundary a bound refuses.
 */
const WINDOW_MS = 30 * 60_000;

// ---------------------------------------------------------------- the scripts

/**
 * The bound the flagship carries beyond what `boundsFor` builds: a cap on the
 * transaction fee. Shared with the deployment and with the guard's own adoption
 * probe, which has to build exactly the same bound to recognise a treasury that
 * is already on chain.
 */
function flagshipExtraBounds({ wallet, walletTokenName }: BoundContext): Bound[] {
  return [
    {
      tag: "transaction-fee cap",
      script: feeCapScript({ wallet, walletTokenName, maxFee: Number(TX_FEE_CAP) }),
      next: () => 0,
    },
  ];
}

// ---------------------------------------------------------------- the account

/**
 * A key account from a mnemonic, whose `address` is its **enterprise** address.
 *
 * The deployment's recipient allow-list names full addresses, and the treasury's
 * payer must be one of them: the payer's change output (and any collateral
 * return) lands on the payer's own address, and an output the allow-list does
 * not name is refused. The demo's operator would be paid at its enterprise
 * address, so that is the address the payer uses too.
 */
async function keyAccount(provider: YaciProvider, mnemonic: string): Promise<Account> {
  const wallet = new MeshWallet({
    networkId: NETWORK_ID,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: mnemonic.trim().split(/\s+/) },
  });
  await wallet.init();
  const { pubKeyHash } = deserializeAddress(await wallet.getChangeAddress());
  return {
    wallet,
    address: enterpriseAddressOf(pubKeyHash),
    keyHash: pubKeyHash,
    enterpriseAddress: enterpriseAddressOf(pubKeyHash),
  };
}

/** The enterprise key address a key hash is paid at (the allow-list's own form). */
function enterpriseAddressOf(keyHash: string): string {
  return serializeAddressObj(pubKeyAddress(keyHash), NETWORK_ID);
}

// ------------------------------------------------------------------- the plan

interface Context {
  provider: YaciProvider;
  deployed: DeployedTreasury;
  interval: number;
  /** The asset units the deployment's per-asset caps name. */
  assets: { unit: string }[];
  /** The payer: its UTxOs pay the fee, and its change lands on its own address. */
  payer: Account;
  /** The governed service-fee beneficiary, paid at its enterprise address. */
  feeAddress: string;
  /** The community's governed rate, in basis points. */
  rateBps: number;
}

/**
 * One reading of the live state, and everything the four transactions are built
 * from.
 *
 * The validity window is part of it rather than recomputed per build: a stateful
 * bound charges a spend to the period its window lies in, so fixing the window
 * once is what makes the refusals literally the accepted transaction with one
 * field changed - same inputs, same outputs, same window, same period.
 */
interface Snapshot {
  walletUtxo: UTxO;
  payerUtxos: UTxO[];
  validFrom: number;
  validUntil: number;
  /** The cap period this snapshot's window is charged to. */
  period: number;
}

/** Read the live state once: the wallet, the payer, and the period now falls in. */
async function readSnapshot(ctx: Context): Promise<Snapshot> {
  const { validFrom, validUntil } = capPeriodWindow(
    await devnetSlotConfig(),
    await chainNowMs(),
    ctx.interval,
    WINDOW_MS,
  );
  return {
    walletUtxo: await walletUtxoNow(ctx),
    payerUtxos: await payerUtxosNow(ctx),
    validFrom,
    validUntil,
    period: periodEnd(validFrom, ctx.interval),
  };
}

interface SpendOptions {
  /** Where the payout goes: an allow-listed address, or one that is not. */
  to: string;
  /** The payout, in lovelace. */
  payout: bigint;
  /** The service fee paid to the governed beneficiary, in lovelace. */
  serviceFee: bigint;
  /** The operator key hashes the spend declares as signers (the M-of-N floor). */
  signers: string[];
}

interface Plan {
  tx: string;
  fee: bigint;
  /**
   * The cap period the spend is charged to: the period its validity window
   * sits in, which is what the wallet's re-created datum will name.
   */
  period: number;
  /** The accumulator state the wallet carries once this spend lands. */
  next: WalletState;
  /** What this spend moves out of the wallet: payout + service fee. */
  moved: bigint;
}

/** The accumulators the wallet's own UTxO carries right now. */
function walletStateOfUtxo(ctx: Context, walletUtxo: UTxO): WalletState {
  return walletStateOf(
    ctx.deployed.wallet.spenders,
    decodeWalletSpenders(walletUtxo.output.plutusData) ?? [],
    ctx.assets,
  );
}

/** The wallet's UTxO as the chain holds it, read through the transaction route. */
async function walletUtxoNow(ctx: Context): Promise<UTxO> {
  const utxo = await confirmedUtxo(
    ctx.provider,
    ctx.deployed.walletAddress,
    await ctx.provider.fetchAddressUTxOs(ctx.deployed.walletAddress),
    { log: console.log },
  );
  if (utxo === undefined) {
    throw new Error(`the flagship wallet is not at ${ctx.deployed.walletAddress}`);
  }
  return utxo;
}

/** The payer's spendable UTxOs, read from the chain rather than the wallet cache. */
async function payerUtxosNow(ctx: Context): Promise<UTxO[]> {
  return spendableUtxos(await ctx.provider.fetchAddressUTxOs(ctx.payer.address));
}

/**
 * Build one spend of the wallet from `snapshot`, without submitting anything.
 *
 * The continuation datum is charged exactly as the stateful bounds demand: the
 * ADA cap's own accumulator accumulates within its period and rolls over
 * outside it, and every other bound keeps what the input datum carries.
 */
async function planSpend(
  ctx: Context,
  snapshot: Snapshot,
  opts: SpendOptions,
): Promise<Plan> {
  const { walletUtxo, validFrom, validUntil, period } = snapshot;
  const state = walletStateOfUtxo(ctx, walletUtxo);
  const samePeriod = state.period === period;
  const moved = opts.payout + opts.serviceFee;

  const next: WalletState = {
    period,
    ada: (samePeriod ? state.ada : 0n) + moved,
    assets: Object.fromEntries(
      ctx.assets.map(({ unit }) => [
        unit,
        (samePeriod ? (state.assets[unit] ?? 0n) : 0n),
      ]),
    ),
  };

  const removed: Asset[] = [
    { unit: "lovelace", quantity: moved.toString() },
  ];
  const parts = walletSpendPartsWithReferences({
    wallet: ctx.deployed.wallet.ref,
    walletUtxo,
    settingsUtxo: ctx.deployed.config.utxo,
    datum: walletDatumFor(ctx.deployed.wallet.spenders, period, next),
    payoutAddress: opts.to,
    payoutAmount: [{ unit: "lovelace", quantity: opts.payout.toString() }],
    changeAmount: subtractAssets(walletUtxo.output.amount, removed),
    signers: opts.signers,
    spenders: ctx.deployed.wallet.spenders,
    validFrom,
    validUntil,
    mode: "reference",
  });

  const built = await buildParts(ctx, snapshot, [
    ...(parts as unknown[]),
    // The service-fee rate cap reads the governed terms off the settings UTxO.
    referenceInput({ utxo: ctx.deployed.settings.utxo }),
    ...(opts.serviceFee > 0n
      ? [
          output({
            label: "service-fee",
            address: ctx.feeAddress,
            value: [{ unit: "lovelace", quantity: opts.serviceFee.toString() }],
          }),
        ]
      : []),
  ] as PartsInput);

  return { ...built, next, moved, period };
}

/**
 * Build `parts` with the payer paying, on the same builder the devnet flows use:
 * scripts are evaluated **locally** (Scalus), so a bound that refuses does so
 * here, before anything is submitted.
 */
async function buildParts(
  ctx: Context,
  snapshot: Snapshot,
  parts: PartsInput,
): Promise<{ tx: string; fee: bigint }> {
  const slots = await devnetSlotConfig();
  const builder = new TxBuilder({
    network: customNetwork({
      networkId: NETWORK_ID,
      systemStart: slots.zeroTime,
      slotLengthMs: slots.slotLength,
      epochLength: slots.epochLength,
    }),
    provider: ctx.provider,
  });
  const { tx, fee } = await builder.build(parts, {
    payer: { changeAddress: ctx.payer.address, utxos: snapshot.payerUtxos },
  });
  return { tx, fee };
}

/**
 * The chain's own answer to a submission.
 *
 * The repo's `landTx` swallows a *successful* submit's body, and on a hosted
 * port a rejection can arrive as a 2xx with an error in the body - so this flow
 * asks the submit route itself and reports what it said, rather than inferring
 * it from a read that never catches up.
 */
async function submitSigned(tx: string): Promise<string> {
  const res = await fetch(`${STORE_URL}tx/submit`, {
    method: "POST",
    headers: { "Content-Type": "application/cbor" },
    body: Buffer.from(tx, "hex"),
  });
  const answer = await res.text();
  return res.ok
    ? `HTTP ${res.status} ${answer.slice(0, 200)}`
    : `REFUSED: HTTP ${res.status} ${answer.slice(0, 600)}`;
}

/**
 * The chain's own verdict on a built transaction, from its evaluator: the same
 * scripts under the same ledger rules, costing nothing. The local Scalus
 * evaluator is what the build itself uses, so this is the independent second
 * opinion a public chain is worth asking for.
 */
async function ledgerVerdict(tx: string): Promise<string> {
  const res = await fetch(`${STORE_URL}utils/txs/evaluate`, {
    method: "POST",
    headers: { "Content-Type": "application/cbor" },
    body: tx,
  });
  return `HTTP ${res.status} ${(await res.text()).slice(0, 1500)}`;
}

// --------------------------------------------------------------- the printing

/** A transaction's inputs, outputs, collateral and fee, read back off its own CBOR. */
function describeTx(tx: string): string {
  const body = deserializeTx(tx).body().toCore();
  const value = (v: { coins: bigint; assets?: Map<string, bigint> }): string => {
    const tokens = [...(v.assets ?? new Map<string, bigint>())]
      .map(([unit, quantity]) => `+${quantity} ${unit.slice(0, 20)}`)
      .join(" ");
    return `${Number(v.coins) / 1e6} ADA${tokens === "" ? "" : ` ${tokens}`}`;
  };
  const lines: string[] = [];
  const inputs = body.inputs.map((i) => `${i.txId}#${i.index}`);
  lines.push(`  inputs:      ${inputs.length}`);
  for (const ref of inputs) lines.push(`                 ${ref}`);
  for (const col of body.collaterals ?? []) {
    lines.push(`                 (collateral) ${col.txId}#${col.index}`);
  }
  lines.push(`  outputs:     ${body.outputs.length}`);
  for (const out of body.outputs) lines.push(`                 ${out.address} ${value(out.value)}`);
  if (body.collateralReturn !== undefined && body.collateralReturn !== null) {
    lines.push(
      `                 (collateral return) ${body.collateralReturn.address} ` +
        value(body.collateralReturn.value),
    );
  }
  lines.push(`  ref inputs:  ${(body.referenceInputs ?? []).length}`);
  lines.push(`  fee:         ${body.fee} lovelace`);
  return lines.join("\n");
}

// ------------------------------------------------------------------- the run

async function runGuardrails(): Promise<Report> {
  const checks = new Checks();
  try {
    const provider = makeProvider();
    console.log(`network: ${NETWORK_NAME}${ON_DEVNET ? " (a devnet)" : ""}`);
    if (ON_DEVNET) {
      // The flow proves whatever deployment the record names for the network the
      // seam is on, and it deploys nothing - so a devnet is a legitimate place to
      // exercise it (its cap periods are ten minutes rather than five days, so
      // the accumulators turn over between runs). It is just not the flagship.
      console.log(
        "note: the seam is on a devnet, so these checks prove that deployment, " +
          "not preprod's flagship - run with `INDEXER_URL=` (blank) for that",
      );
    }

    // ----- the deployment's keys, from ../.env -----------------------------
    const values = readEnv();
    const prefix = recordPrefix(NETWORK_NAME);
    const operatorHashes = (values.get(`${prefix}OPERATORS`) ?? "")
      .split(",")
      .map((h) => h.trim())
      .filter((h) => h !== "");
    const mnemonics = (values.get(`${prefix}DEMO_OPERATOR_MNEMONICS`) ?? "")
      .split(",")
      .map((m) => m.trim())
      .filter((m) => m !== "");
    const payerIndex = Number.parseInt(values.get(`${prefix}PAYER_OPERATOR_INDEX`) ?? "3", 10);
    if (operatorHashes.length < FLAGSHIP_THRESHOLD || mnemonics.length !== operatorHashes.length) {
      throw new Error(
        `../.env records ${operatorHashes.length} operator hash(es) and ` +
          `${mnemonics.length} mnemonic(s) under ${prefix}; the flow needs the whole ` +
          `committee (run \`just demo-boot\` on preprod first)`,
      );
    }
    if (!Number.isInteger(payerIndex) || payerIndex < 0 || payerIndex >= mnemonics.length) {
      throw new Error(
        `${prefix}PAYER_OPERATOR_INDEX=${payerIndex} is not one of the ` +
          `${mnemonics.length} operators`,
      );
    }

    const funder = await devnetFunder(provider);
    const accounts = await Promise.all(
      mnemonics.map((phrase) => keyAccount(provider, phrase)),
    );
    // The mnemonic and the hash list are two records of the same committee; a
    // drift between them would sign with a key the deployment never admitted.
    for (const [index, account] of accounts.entries()) {
      if (account.keyHash !== operatorHashes[index]?.toLowerCase()) {
        throw new Error(
          `operator ${index} derives ${account.keyHash.slice(0, 12)}..., but ` +
            `${prefix}OPERATORS names ${operatorHashes[index]?.slice(0, 12)}... - the ` +
            "mnemonic list and the hash list disagree",
        );
      }
    }
    // The payer is the operator that pays the fee; its change and any collateral
    // return land on its own (allow-listed) enterprise address. The committee's
    // first operator also signs, so the floor is three.
    const payer = accounts[payerIndex]!;
    const beneficiary = accounts[4]!;

    console.log(`funder:   ${funder.address}`);
    console.log(`operators: ${operatorHashes.length} (threshold ${FLAGSHIP_THRESHOLD})`);
    console.log(`payer:    operator ${payerIndex} at ${payer.address}`);
    console.log(`beneficiary: operator 4 at ${beneficiary.address}`);

    // ----- adopt the live deployment, hash for hash ------------------------
    const fixturePolicy = resolveScriptHash(ALWAYS_TRUE.cbor, "V3");
    const tokenUnit = fixturePolicy + TOKEN_NAME;
    const config: DaoConfig = {
      threshold: FLAGSHIP_THRESHOLD,
      operators: operatorHashes,
      // The same three the deployment's allow-list names, in the same order: the
      // funder's own change address, the payer operator, and the beneficiary.
      recipients: [funder.address, payer.enterpriseAddress, beneficiary.enterpriseAddress],
      adaCap: Number(ADA_CAP),
      assets: [{ unit: tokenUnit, cap: TOKEN_CAP }],
      feeBps: FEE_BPS,
      feeBeneficiary: beneficiary.keyHash,
      applyDelaySecs: APPLY_DELAY_SECS,
    };
    const interval = await devnetEpochMs();
    console.log(`epoch:    ${interval} ms (the period the caps charge to)`);
    console.log("");
    console.log("adopting the live deployment (rebuilding every bound from `../.env`) ...");
    const deployed = await adoptTreasury(config, {
      provider,
      funder,
      interval,
      omitBounds: [],
      extraBounds: flagshipExtraBounds,
      log: (line) => console.log(`  ${line}`),
    });
    if (deployed === null) {
      throw new Error(
        "no deployment on this chain matches the configuration ../.env describes: the " +
          "bounds this flow would rebuild do not hash to the script hashes the wallet's " +
          "datum names. Nothing is proven rather than something wrong - check " +
          `${prefix}OPERATORS / ${prefix}PAYER_ADDRESS, or re-run \`just demo-boot\`.`,
      );
    }

    console.log("");
    console.log(`treasury: ${deployed.walletAddress}`);
    console.log(`wallet:   ${deployed.walletHash}`);
    console.log("bounds, as rebuilt and matched against the wallet datum:");
    for (const spender of deployed.wallet.spenders) {
      console.log(`  ${spender.tag.padEnd(28)} ${spender.ref.hash}`);
    }

    // ----- the two instances and the governed terms ------------------------
    const settingsDatum = decodeSettingsDatum(deployed.settings.utxo.output.plutusData);
    const terms =
      settingsDatum === null ? null : decodeTreasurySettings(settingsDatum.current);
    if (terms === null) {
      throw new Error("the fee-terms settings datum did not decode as TreasurySettings");
    }
    checks.record(
      "the governed fee terms are the ones the deployment recorded",
      terms.rateBps === FEE_BPS && terms.beneficiary === beneficiary.keyHash.toLowerCase(),
      `TreasurySettings { apply_delay: ${terms.applyDelayMs} ms, fee: { beneficiary: ` +
        `${terms.beneficiary}, rate_bps: ${terms.rateBps} } }`,
    );

    // ----- one snapshot of the live state ----------------------------------
    const ctx: Context = {
      provider,
      deployed,
      interval,
      assets: config.assets,
      payer,
      feeAddress: enterpriseAddressOf(terms.beneficiary),
      rateBps: terms.rateBps,
    };
    const snapshot = await readSnapshot(ctx);

    const state = walletStateOfUtxo(ctx, snapshot.walletUtxo);
    const heldAda =
      snapshot.walletUtxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0";
    console.log("");
    console.log(`snapshot: wallet UTxO ${outRefKey(snapshot.walletUtxo)}`);
    console.log(`          holds ${Number(heldAda) / 1e6} ADA`);
    console.log(
      `          epoch accumulator: ${Number(state.ada) / 1e6} ADA in period ` +
        `${state.period}${state.period === 0 ? " (never spent)" : ""}`,
    );
    console.log(`          payer holds ${snapshot.payerUtxos.length} spendable UTxO(s)`);

    if (snapshot.payerUtxos.length < 2) {
      throw new Error(
        `the payer ${payer.address} holds ${snapshot.payerUtxos.length} spendable UTxO(s), ` +
          "and a script spend needs at least two (one for the fee, a distinct one to put up " +
          "as collateral). Top the payer up with a second output and retry.",
      );
    }

    // ----- the amounts, from the governed rate -----------------------------
    if (ctx.rateBps <= 0 || ctx.rateBps >= 10_000) {
      throw new Error(`the governed rate ${ctx.rateBps} bps cannot bound a service fee`);
    }
    // The rate cap is `charge * 10_000 <= rate_bps * moved`, so at the charge the
    // payout is `charge * (10_000 - rate) / rate`: at 200 bps, 49 ADA for 1 ADA.
    const payout = (SERVICE_FEE * (10_000n - BigInt(ctx.rateBps))) / BigInt(ctx.rateBps);
    const moved = payout + SERVICE_FEE;
    const bound = (BigInt(ctx.rateBps) * moved) / 10_000n;
    // What the period has left: the cap, less what the wallet's own datum says it
    // has already been charged - in this period only, since a spend outside its
    // charging period starts at zero.
    const capLeft = ADA_CAP - (state.period === snapshot.period ? state.ada : 0n);
    console.log("");
    console.log(
      `rebalance: ${SERVICE_FEE} lovelace fee (${(Number(SERVICE_FEE) / 1e6).toFixed(2)} ADA) ` +
        `against ${moved} lovelace moved (${(Number(moved) / 1e6).toFixed(2)} ADA); the ` +
        `${ctx.rateBps} bps rate admits ${bound}`,
    );
    // One lovelace of that room is spent on the rate twin, which moves one
    // lovelace more than this transaction does: without it, the ADA cap would
    // refuse the rate twin too and which bound answered would be a coin toss.
    if (moved + 1n > capLeft) {
      throw new Error(
        `the rebalance moves ${moved} lovelace but only ${capLeft} is left under the ` +
          `${Number(ADA_CAP) / 1e6} ADA epoch cap in the period ending ` +
          `${new Date(snapshot.period).toISOString()}; the wallet has moved ` +
          `${Number(state.period === snapshot.period ? state.ada : 0n) / 1e6} ADA already, ` +
          `and nothing can be proven from this state until the period turns over.`,
      );
    }
    if (payout + SERVICE_FEE > BigInt(heldAda) - CONTINUATION_FLOOR) {
      throw new Error(
        `the rebalance pays out ${payout + SERVICE_FEE} lovelace but the wallet holds ` +
          `${heldAda}, less the ${CONTINUATION_FLOOR} lovelace a continuation output must keep`,
      );
    }

    // Three of the five operators sign, and the payer is one of them.
    const signers = [accounts[0]!.keyHash, accounts[1]!.keyHash, payer.keyHash];
    const signerAccounts = [accounts[0]!, accounts[1]!, payer];

    const boundRefusal = (tag: string): RefusalExpectation => {
      const spender =
        deployed.wallet.spenders.find((s) => s.tag === tag) ??
        deployed.wallet.spenders.find((s) => s.tag.startsWith(`${tag} (`));
      if (spender === undefined) {
        throw new Error(
          `no bound "${tag}" among ${deployed.wallet.spenders.map((s) => s.tag).join(", ")}`,
        );
      }
      // The evaluator labels a bound's withdraw-0 by the label we gave it, so a
      // rejection names the bound, not just its script hash.
      return { hash: spender.ref.hash, purpose: `withdrawal "${spender.tag}"` };
    };

    // ----- 1. the allowed rebalance ----------------------------------------
    checks.scenario("the allowed rebalance");
    const accepted = await planSpend(ctx, snapshot, {
      to: payer.enterpriseAddress,
      payout,
      serviceFee: SERVICE_FEE,
      signers,
    });
    console.log("");
    console.log(`=== the allowed rebalance (${accepted.tx.length / 2} bytes) ===`);
    console.log(`  pays:    ${payout} lovelace to ${payer.enterpriseAddress} (allow-listed)`);
    console.log(`  fee:     ${SERVICE_FEE} lovelace to ${ctx.feeAddress} (the governed beneficiary)`);
    console.log(
      `  wallet:  re-created at ${deployed.walletAddress}, accumulator -> ` +
        `${Number(accepted.next.ada) / 1e6} ADA of the ${Number(ADA_CAP) / 1e6} ADA cap`,
    );
    console.log(describeTx(accepted.tx));
    checks.pass(
      "the allowed rebalance builds inside every bound",
      `${moved} lovelace moved, ${SERVICE_FEE} charged against the ${ctx.rateBps} bps rate ` +
        `(bound ${bound}); ${accepted.tx.length / 2} bytes, plan fee ${accepted.fee} lovelace`,
    );
    if (EVALUATE) {
      console.log(`  ledger:  ${await ledgerVerdict(accepted.tx)}`);
    }

    // ----- 2. three refusals, one changed field each -----------------------
    checks.scenario("the refusals, each one field from the same transaction");
    const unapproved = enterpriseAddressOf(UNAPPROVED_KEY_HASH);

    /** Build a twin the bound under test must refuse, and attribute the refusal. */
    async function expectRefused(p: {
      label: string;
      changed: string;
      tag: string;
      options: SpendOptions;
    }): Promise<void> {
      const expected = boundRefusal(p.tag);
      let failure: unknown;
      try {
        await planSpend(ctx, snapshot, p.options);
      } catch (err) {
        failure = err;
      }
      if (failure === undefined) {
        checks.fail(
          p.label,
          `the transaction was ACCEPTED - the ${p.tag} did not fire`,
        );
        return;
      }
      const refusal = attributeRefusal(failure, expected);
      console.log("");
      console.log(`=== refusal: ${p.label} ===`);
      console.log(`  changes: ${p.changed}`);
      console.log(`  targets: ${p.tag} [script ${expected.hash}]`);
      console.log(`  ledger:  ${refusal.message}${refusal.script === undefined ? "" : ` [script ${refusal.script}]`}`);
      checks.record(
        p.label,
        refusal.matched,
        refusal.matched
          ? `${p.tag} refused it\n` +
            `           changed: ${p.changed}\n` +
            `           evaluator: ${refusal.message} [script ${refusal.script}]`
          : `refused, but NOT by ${p.tag} (${expected.hash}, ${expected.purpose ?? "any"}):\n` +
            `           ${firstLine(failure)}${refusal.script === undefined ? " (no script hash reported)" : ` [script ${refusal.script}]`}`,
      );
    }

    await expectRefused({
      label: "an unapproved recipient is refused by the recipient allow-list",
      changed: `the payout address: ${payer.enterpriseAddress} -> ${unapproved} (a key hash no allow-list names)`,
      tag: "recipient allow-list",
      options: { to: unapproved, payout, serviceFee: SERVICE_FEE, signers },
    });

    // The amount: the tightest payout the cap refuses. The bound is
    // `accumulated + moved <= max_spend`, so with `capLeft` uncharged this
    // period a payout of `capLeft - fee + 1` puts the period one lovelace over
    // - the smallest over-cap transaction there is, and the cheapest for the
    // treasury to fund. The recipient and the rate are the accepted
    // transaction's, so the cap is the only bound that can refuse it.
    const overCapPayout = capLeft - SERVICE_FEE + 1n;
    if (overCapPayout + SERVICE_FEE > BigInt(heldAda) - CONTINUATION_FLOOR) {
      // Not a refusal, and not worth pretending: the bound cannot be reached
      // from this treasury. Say what it would take rather than aborting the run
      // - the other two refusals and the fee charge are still provable.
      checks.fail(
        "an amount over the ADA epoch cap is refused by the ADA epoch cap",
        `not provable on this treasury: the over-cap transaction pays out ` +
          `${overCapPayout} lovelace, and the wallet holds ${heldAda}, less the ` +
          `${CONTINUATION_FLOOR} lovelace a continuation output must keep. Top the treasury ` +
          `up (just -f off-chain/Justfile preprod-deposit --amount <lovelace> --submit) and ` +
          `retry.`,
      );
    } else {
      await expectRefused({
        label: "an amount over the ADA epoch cap is refused by the ADA epoch cap",
        changed: `the payout: ${payout} -> ${overCapPayout} lovelace (one lovelace over the ${capLeft} lovelace this period has left)`,
        tag: "ADA epoch cap",
        options: { to: payer.enterpriseAddress, payout: overCapPayout, serviceFee: SERVICE_FEE, signers },
      });
    }

    // The fee: one lovelace above the governed rate of what moved. The ADA
    // accumulator has room (checked above), so the rate cap is the only bound
    // that can refuse it.
    await expectRefused({
      label: "a fee above the governed rate is refused by the service-fee rate cap",
      changed: `the service fee: ${SERVICE_FEE} -> ${SERVICE_FEE + 1n} lovelace (the ${ctx.rateBps} bps rate of ${moved} admits ${bound})`,
      tag: "service-fee rate cap",
      options: {
        to: payer.enterpriseAddress,
        payout,
        serviceFee: SERVICE_FEE + 1n,
        signers,
      },
    });

    // ----- 3. submit, and read the fee charge back off the chain -----------
    if (!SUBMIT) {
      console.log("");
      console.log("not submitted. Re-run with --submit to send the allowed rebalance.");
      return { flow: "preprod-guardrails", checks: checks.checks };
    }

    checks.scenario("the fee charge, on-chain");
    // Rebuild from fresh reads before sending: the snapshot above is minutes old
    // by the time the refusals have been evaluated, and the wallet's UTxO is the
    // one thing a stale build gets wrong.
    const fresh = await planSpend(
      ctx,
      await readSnapshot(ctx),
      {
        to: payer.enterpriseAddress,
        payout,
        serviceFee: SERVICE_FEE,
        signers,
      },
    );
    let signed = fresh.tx;
    for (const account of signerAccounts) {
      signed = await account.wallet.signTx(signed, true);
    }
    await writeFile(OUT_PATH, signed);
    const txId = resolveTxHash(signed);
    console.log("");
    console.log(`submitting ${txId} (signed CBOR left at ${OUT_PATH}) ...`);
    console.log(`  chain:   ${await submitSigned(signed)}`);
    await waitForTx(provider, txId, CONFIRM_MS);
    console.log(`  landed:  ${txId}`);
    checks.pass("the allowed rebalance is accepted", `tx ${txId}`);

    // The fee charge, from the accepted transaction's own output.
    const io = await provider.fetchUTxOs(txId);
    const paid = io
      .filter((utxo) => utxo.output.address === ctx.feeAddress)
      .map((utxo) => BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"))
      .reduce((sum, quantity) => sum + quantity, 0n);
    checks.record(
      "the service fee is a real output to the governed beneficiary",
      paid === SERVICE_FEE,
      `charge ${paid} lovelace = ${ctx.rateBps} bps x ${moved} moved (bound ${bound}); ` +
        `beneficiary ${ctx.feeAddress}; tx ${txId}`,
    );

    // The chain's own word on the accumulator, not the submission's.
    const after = await walletUtxoNow(ctx);
    const afterState = walletStateOfUtxo(ctx, after);
    console.log("");
    console.log(`after:    wallet UTxO ${outRefKey(after)}`);
    console.log(
      `          epoch accumulator ${Number(state.ada) / 1e6} ADA (period ${state.period}) -> ` +
        `${Number(afterState.ada) / 1e6} ADA (period ${afterState.period})` +
        (state.period === fresh.period
          ? ""
          : " - the stored period had turned over, so the accumulator starts again"),
    );
    // What the chain should now hold is what the submitted transaction *declared*
    // (`fresh`), compared field by field against a fresh read: the accumulator
    // rolls over outside its period, so `state.ada + moved` is only the right
    // answer while the stored period is still the one being charged.
    checks.record(
      "the wallet was re-created at its own address with the accumulator charged",
      after.input.txHash === txId &&
        afterState.ada === fresh.next.ada &&
        afterState.period === fresh.period,
      `${outRefKey(after)} carries ${Number(afterState.ada) / 1e6} ADA of the ` +
        `${Number(ADA_CAP) / 1e6} ADA cap in the period it was charged (${afterState.period})`,
    );
    return { flow: "preprod-guardrails", checks: checks.checks };
  } catch (err) {
    return { flow: "preprod-guardrails", checks: checks.checks, error: describeError(err) };
  }
}

/** CLI: run the flow, print every check, and exit non-zero on any failure. */
async function main(): Promise<void> {
  const report = await runGuardrails();
  printReport(report);
  const { passed, failed } = counts(report);
  console.log("");
  console.log(`${passed} held, ${failed} did not`);
  if (failed > 0 || report.error !== undefined) process.exit(1);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
