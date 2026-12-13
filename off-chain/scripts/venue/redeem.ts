/**
 * The venue flow's last stage: **the treasury redeems its position**.
 *
 * `venue-scoop` leaves the treasury's LP parked at the adapter's address
 * (`treasury_liquidity_adapter.else`), labelled with the treasury's own
 * `PositionDatum`. The adapter is a *forced forwarder*: it admits a spend only
 * while (a) the treasury's registry maps the adapter's own hash to the
 * delegate's hash and (b) that delegate's withdraw-0 runs in the same
 * transaction. So the exit is not "spend the position" but "spend the position
 * *through the adapter*, with the delegate registered and present".
 *
 * What this run does, in order:
 *
 *   1. **Opens the delegate's reward account**, in a transaction of its own
 *      (a *legacy* registration certificate needs no script approval). The
 *      ledger refuses a withdraw-0 whose account does not exist yet
 *      (`ConwayWithdrawalsMissingAccounts`), and certificates are not applied
 *      before that check - which is why the registration cannot ride the
 *      redeem. Idempotent: a second run reports the account already exists.
 *
 *   2. **Redeems**: it finds the position UTxO at the adapter's address carrying
 *      the venue's LP (`pool.hash`), builds the spend from the library's own
 *      parts - `authorizationParts(scriptCred(venueDelegate.hash), { scriptCbor })`
 *      (the delegate's `withdraw` ignores its redeemer, so the authorizer's
 *      default unit is correct), `referenceInput({ utxo: registryUtxo })`,
 *      `spend.plutus({ utxo: position, script: adapter, redeemer })` - and pays
 *      the position home to the treasury's wallet. `forwardParts` is
 *      deliberately NOT used: it builds the *counter* example's continuation
 *      output at the forwarder, which the delegate's own rule forbids on a
 *      redeem.
 *
 *      One consequence of that rule, and the reason the redeem is built with
 *      explicit options rather than the plain `buildWith`: the delegate admits
 *      only outputs at the treasury's wallet, back to the adapter, or at an
 *      allow-listed venue - a key address is never legal - so a builder-made
 *      *change* output at the payer's key address would be refused. The
 *      leftover (the position's whole value, the LP included) is therefore sent
 *      to the treasury's wallet with `sendAllTo`, and the collateral is a
 *      lovelace-only UTxO given as a part with no return.
 *
 *   3. **Refuses the same spend without the delegate's withdraw-0** and
 *      attributes the refusal to the adapter's forced-forward rule
 *      (`validate_forward -> delegate_invoked`), evaluated locally - never
 *      submitted.
 *
 *   4. **Refuses the same spend aimed at a key address** - the accepted redeem
 *      with the delegate present and one thing changed: the address its value
 *      goes to, from the treasury's wallet to the payer's own key address - and
 *      attributes that refusal to the delegate's custody rule
 *      (`validate_position_spend -> destination_allowed`, which admits only the
 *      treasury's wallet, the adapter and allow-listed venues). This is the
 *      demonstrable form of "no operator can take custody": the twin differs
 *      from the accepted transaction in exactly one output's address, and the
 *      ledger's own error names the delegate that refused it.
 *
 *   5. **Reads the outcome back off the chain**: the position UTxO is gone, the
 *      adapter holds no LP of that policy, and the treasury's wallet holds it.
 *
 * Re-running is safe: with no position at the adapter, it reports what the
 * record already holds - the redeem and both refusals - rather than failing. It
 * records `redeem: { tx, spent, at }` and `custody: { refusals: [...] }` in
 * `off-chain/.venue/deployment.json`.
 *
 * Run: `just -f off-chain/Justfile venue-redeem` (needs a devnet running, the
 * venue deployed - which now leaves the adapter's registry entry in place from
 * its launch datum, so no `venue-register` round is needed - and a position from
 * `venue-order` + `venue-scoop`).
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  authorizationParts,
  SETTINGS_TOKEN_NAME,
  type ScriptAuthorizer,
} from "@contracts-library/meshjs";
import {
  applyParamsToScript,
  certificate,
  collateral,
  customNetwork,
  mConStr0,
  mConStr1,
  type PartsInput,
  type PlutusScript,
  referenceInput,
  resolveScriptHash,
  serializeRewardAddress,
  spend,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";

import {
  Checks,
  counts,
  describeError,
  printReport,
  type Report
} from "../../src/flows/checks.js";
import {
  scriptCred
} from "../../src/flows/dao-round.js";
import {
  outRefKey,
  validatorCode
} from "../../src/flows/deploy.js";
import {
  devnetFunder,
  makeProvider,
  type YaciProvider
} from "../lib/devnet.js";
import {
  type Account,
  chainNowMs,
  devnetSlotConfig,
  fundedAccount,
  landTx,
  NETWORK_ID,
  spendableUtxos,
  utxoOf
} from "../../src/flows/chain.js";
import {
  attributeRefusal,
  firstLine
} from "../../src/flows/refusal.js";

const RECORD = fileURLToPath(new URL("../../.venue/deployment.json", import.meta.url));

/** Lovelace a collateral input must put up (the fee is well under an ADA). */
const COLLATERAL_LOVELACE = 5_000_000n;
/** Lovelace the payer's one input must carry, to cover the exit's fee. */
const PAYER_LOVELACE = 1_000_000n;

interface OutRef {
  txHash: string;
  outputIndex: number;
}

/** One refusal this run demonstrated, as the deployment record keeps it. */
interface CustodyRefusal {
  /** The check's own label: what was changed, and which script refused it. */
  case: string;
  /** The script hash the refusal is attributed to. */
  by: string;
  /** The branch that refused it, in the validator's own terms. */
  branch: string;
  /** The evaluator's first line, the ledger's own error. */
  evaluator: string;
  at: string;
}

interface Deployment {
  adapter: { hash: string; address: string };
  venueDelegate: { hash: string };
  order: { hash: string; address: string };
  pool: { hash: string; address: string; lpName?: string };
  registry: {
    policy: string;
    address: string;
    utxo: OutRef;
  };
  treasury: { walletAddress: string; walletHash: string };
  redeem?: { tx: string; spent: string; at: string };
  custody?: { refusals: CustodyRefusal[] };
}

function readRecord(): Deployment {
  if (!existsSync(RECORD)) {
    throw new Error(`no deployment at ${RECORD} - run the venue stage first`);
  }
  return JSON.parse(readFileSync(RECORD, "utf8")) as Deployment;
}

/** `txHash#outputIndex`, the key the ledger names an input by. */
const refKey = (ref: OutRef): string => `${ref.txHash.toLowerCase()}#${ref.outputIndex}`;

/** The short form of a 28-byte hash, for logs. */
const short = (hash: string): string => `${hash.slice(0, 12)}...`;

/** A POSIX-ms timestamp as human-readable evidence. */
const asDate = (ms: number) => new Date(ms).toISOString();

/** The parameterised Plutus V3 script MeshJS expects. */
function script(code: string): PlutusScript {
  return { code, version: "V3" };
}

/** A parts builder on the devnet's own slot clock. */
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
 * A *legacy* registration certificate needs no script approval.
 *
 * Returns whether this run registered it; a credential survives across runs on
 * a devnet that is not reset, and the ledger rejects a second registration.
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
    await landTx(
      provider,
      "register the delegate's stake credential",
      async () => tx,
      [payer],
      () => {},
    );
    return true;
  } catch (err) {
    if (String((err as Error)?.message ?? err).includes("StakeKeyRegistered")) {
      return false;
    }
    throw err;
  }
}

// ------------------------------------------------------------------- the run

export async function runVenueRedeem(): Promise<Report> {
  const checks = new Checks();
  const log = (line: string) => console.log(line);
  try {
    const provider = makeProvider();
    const funder = await devnetFunder(provider);
    const record = readRecord();

    // ----- rebuild the two parameterised scripts, and check the hashes -----
    const adapterScript = script(
      applyParamsToScript(
        validatorCode("treasury_liquidity_adapter.else"),
        [record.registry.policy, SETTINGS_TOKEN_NAME],
        "Mesh",
      ),
    );
    const adapterHash = resolveScriptHash(adapterScript.code, "V3");
    if (adapterHash !== record.adapter.hash) {
      throw new Error(
        `the rebuilt adapter hashes to ${adapterHash}, the record names ` +
          `${record.adapter.hash}: re-run the venue deploy`,
      );
    }

    const delegateScript = script(
      applyParamsToScript(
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
    );
    const delegateHash = resolveScriptHash(delegateScript.code, "V3");
    if (delegateHash !== record.venueDelegate.hash) {
      throw new Error(
        `the rebuilt delegate hashes to ${delegateHash}, the record names ` +
          `${record.venueDelegate.hash}: re-run the venue deploy`,
      );
    }

    const poolPolicy = record.pool.hash;
    const walletAddress = record.treasury.walletAddress;
    console.log(
      `Connecting to the Yaci devnet ...\n` +
        `Redeeming the treasury's position through the adapter ${short(adapterHash)} ` +
        `(delegate ${short(delegateHash)}, LP policy ${short(poolPolicy)})`,
    );

    // The registry UTxO: the launch one until a Propose/Apply moves it, so it
    // is read from the chain every run. Its one-shot NFT tells it apart.
    const nftUnit = `${record.registry.policy}${SETTINGS_TOKEN_NAME}`;
    const atRegistry = await provider.fetchAddressUTxOs(record.registry.address);
    const registryUtxo = atRegistry.find((utxo) =>
      utxo.output.amount.some((asset) => asset.unit === nftUnit && asset.quantity === "1"),
    );
    if (registryUtxo === undefined) {
      throw new Error(
        `no registry UTxO carrying the NFT ${nftUnit} at ${record.registry.address} - re-run the venue deploy`,
      );
    }

    // ----- the position the treasury holds at the adapter -------------------
    checks.scenario("the position at the adapter");
    const atAdapter = await provider.fetchAddressUTxOs(record.adapter.address);
    const found = atAdapter.find((utxo) =>
      utxo.output.amount.some(
        (asset) => asset.unit.length > 56 && asset.unit.slice(0, 56) === poolPolicy,
      ),
    );

    if (found === undefined) {
      // Re-run: the redeem already happened, so this run reports what the
      // deployment's record holds - the redeem and every refusal it
      // demonstrated - rather than failing on a position that is gone.
      const already = record.redeem;
      console.log(
        `\nNo position carrying ${short(poolPolicy)} LP sits at the adapter - ` +
          `already redeemed${already === undefined ? "" : ` (tx ${already.tx.slice(0, 16)}...)`}.`,
      );
      checks.pass(
        "the position is already gone; nothing to redeem",
        already === undefined
          ? `no LP of policy ${poolPolicy} at ${record.adapter.address.slice(0, 24)}...`
          : `redeemed in ${already.tx.slice(0, 16)}... at ${already.at}`,
      );
      if (already !== undefined) {
        checks.pass(
          "the redeeming transaction was accepted by the registered delegate",
          `tx ${already.tx}, spent ${already.spent}, at ${already.at}`,
        );
      }
      for (const refusal of record.custody?.refusals ?? []) {
        checks.pass(
          `the ${refusal.case} (recorded)`,
          `${refusal.branch} [script ${refusal.by}]\nevaluator:  ${refusal.evaluator}`,
        );
      }
      return { flow: "venue-redeem", checks: checks.checks };
    }

    const lp = found.output.amount.find(
      (asset) => asset.unit.length > 56 && asset.unit.slice(0, 56) === poolPolicy,
    );
    const spentAt = refKey(found.input);
    // The address route reports a `dataHash` beside an inline datum, and MeshJS
    // refuses a UTxO whose `dataHash` is not that datum's hash - so the input is
    // re-read through the transaction route before it is named as a spend.
    const position: UTxO = await utxoOf(provider, found.input);
    checks.record(
      "the treasury holds a labelled position at the adapter",
      lp !== undefined && BigInt(lp.quantity) > 0n,
      `${spentAt} carries ${lp?.quantity} LP of policy ${short(poolPolicy)} ` +
        `(position value: ${position.output.amount.map((a) => `${a.quantity} ${a.unit.slice(0, 10)}`).join(", ")})`,
    );

    // The collateral must be a lovelace-only key UTxO, so the redeem can be
    // built without a collateral return at a key address. The position carries
    // two ADA; the exit's fee and the wallet output's own min-UTxO need more, so
    // the payer also contributes one small UTxO - its leftover is swept to the
    // treasury's wallet with the position (a key-address change output would be
    // refused by the delegate).
    //
    // Both come from a throwaway account funded for this run rather than from
    // the deployment's own payer, which has spent from its UTxO set moments ago
    // (the order, the pool, the scoop and the registration above) and whose
    // store read therefore hands back UTxOs the node may already have spent. A
    // collateral input cannot be re-picked once the transaction is built, and a
    // spent one arrives at the node as `NoCollateralInputs`. A key nothing else
    // has ever touched is unspent by construction - and it keeps the accepted
    // redeem and its two refusal twins sharing one input set exactly.
    const feePayer = await fundedAccount(provider, [6, 2]);
    const spendable = spendableUtxos(await provider.fetchAddressUTxOs(feePayer.address));
    const coinOnly = (utxo: UTxO): bigint | undefined => {
      const [only] = utxo.output.amount;
      return utxo.output.amount.length === 1 && only?.unit === "lovelace"
        ? BigInt(only.quantity)
        : undefined;
    };
    const collateralUtxo = spendable.find(
      (utxo) => (coinOnly(utxo) ?? 0n) >= COLLATERAL_LOVELACE,
    );
    const payerUtxo = spendable.find(
      (utxo) => utxo !== collateralUtxo && (coinOnly(utxo) ?? 0n) >= PAYER_LOVELACE,
    );
    if (collateralUtxo === undefined || payerUtxo === undefined) {
      throw new Error(
        `the fee payer ${feePayer.address} holds no lovelace-only UTxOs for the collateral ` +
          `(${COLLATERAL_LOVELACE}) and the fee (${PAYER_LOVELACE})`,
      );
    }

    // ----- the delegate's reward account, in its own transaction ------------
    checks.scenario("the delegate's reward account");
    const rewardAddress = serializeRewardAddress(delegateHash, true, NETWORK_ID);
    const registered = await registerStakeCredential(provider, funder, delegateHash);
    checks.pass(
      "the delegate's reward account exists, so its withdraw-0 is accepted",
      registered ? "registered by this run" : "already registered",
    );
    {
      const account = await provider.fetchAccountInfo(rewardAddress);
      checks.record(
        "the ledger reports the delegate's reward account active",
        account.active === true,
        `accounts/${rewardAddress} -> active: ${account.active}`,
      );
    }

    // ----- the redeem -------------------------------------------------------
    /**
     * The redeem's parts: the delegate's withdraw-0 (unless we are building the
     * refusal twin), the registry as a reference input, the position spent
     * through the adapter, and a collateral part. `sendTo` is where the whole
     * position goes: the treasury's wallet for the accepted redeem - the only
     * legal destination besides the adapter and an allow-listed venue - and a
     * key address for the custody twin.
     */
    async function buildRedeem(p: { delegate: boolean; sendTo: string }): Promise<string> {
      const authorizer: ScriptAuthorizer = { scriptCbor: delegateScript.code };
      // The outer guards already threw if any of these is absent; re-state it
      // here so the narrowed UTxOs reach the parts builder inside this closure.
      if (registryUtxo === undefined || collateralUtxo === undefined || payerUtxo === undefined) {
        throw new Error(
          "the registry, collateral and payer UTxOs must all be on-chain to build the redeem",
        );
      }
      const parts: PartsInput = [
        ...(p.delegate
          ? authorizationParts(scriptCred(delegateHash), authorizer)
          : []),
        referenceInput({ utxo: registryUtxo }),
        spend.plutus({
          utxo: position,
          script: adapterScript,
          redeemer: { data: mConStr0([]) },
        }),
        collateral({ utxo: collateralUtxo }),
      ];
      const builder = await partsBuilder(provider);
      const { tx } = await builder.build(parts, {
        // Only the chosen key UTxO may be selected - the collateral is given as
        // a part, and no other payer UTxO is offered, so no key-address change
        // output can appear: `sendAllTo` sweeps everything to `sendTo` - the
        // treasury's wallet, or, for the custody twin, a key address.
        payer: { changeAddress: feePayer.address, utxos: [payerUtxo] },
        topUpCollateral: false,
        collateralReturn: false,
        sendAllTo: p.sendTo,
      });
      return tx;
    }

    /**
     * Build a spend the rule under test must refuse, and attribute the refusal
     * to the script and the branch that produced it. The local evaluator runs
     * the same UPLC the ledger would, so nothing here is submitted - and a twin
     * that comes back ACCEPTED is a failed check, never a silent pass.
     */
    async function refused(p: {
      case: string;
      branch: string;
      hash: string;
      purpose: string;
      build: () => Promise<string>;
    }): Promise<CustodyRefusal> {
      let failure: unknown;
      try {
        await p.build();
        failure = undefined;
      } catch (err) {
        failure = err;
      }
      const at = asDate(await chainNowMs(provider));
      if (failure === undefined) {
        checks.fail(
          `the ${p.case}`,
          "the transaction was ACCEPTED (the rule under test did not fire)",
        );
        return { case: p.case, by: p.hash, branch: p.branch, evaluator: "accepted, not refused", at };
      }
      const attributed = attributeRefusal(failure, { purpose: p.purpose, hash: p.hash });
      checks.record(
        `the ${p.case}`,
        attributed.matched,
        attributed.matched
          ? `${p.branch}\nevaluator:  ${attributed.message} [script ${attributed.script}]`
          : `refused, but NOT by the script this case names (${p.hash}):\n${firstLine(failure)}` +
            `${attributed.script === undefined ? " (no script hash reported)" : ` [script ${attributed.script}]`}`,
      );
      return { case: p.case, by: p.hash, branch: p.branch, evaluator: attributed.message, at };
    }

    checks.scenario("the redeem");
    const redeemHash = await landTx(
      provider,
      "redeem the position through the adapter",
      async () => buildRedeem({ delegate: true, sendTo: walletAddress }),
      [feePayer],
      log,
    );
    checks.pass("the redeem is accepted", `tx ${redeemHash.slice(0, 16)}...`);

    checks.scenario("the two rules a position spend has to pass");
    // The same spend without the delegate's withdraw-0: the forced-forward rule
    // refuses it, and the evaluator names the adapter's own spend purpose.
    const noDelegate = await refused({
      case: "same spend without the delegate's withdraw-0 is refused by the adapter",
      branch: "treasury_liquidity_adapter -> validate_forward -> delegate_invoked",
      hash: adapterHash,
      purpose: "spend",
      build: () => buildRedeem({ delegate: false, sendTo: walletAddress }),
    });

    // The custody rule: the same spend with the delegate present and one thing
    // changed - the address the position's whole value goes to. A key address is
    // never legal, and it is the delegate that reads that, so the refusal names
    // the delegate's withdraw-0 and not the adapter that admitted it.
    const keyAddress = await refused({
      case: "same spend aimed at a key address is refused by the delegate",
      branch:
        "treasury_venue_delegate -> validate_position_spend -> destination_allowed " +
        "(only the treasury's wallet, the adapter and allow-listed venues are legal)",
      hash: delegateHash,
      purpose: "withdrawal",
      build: () => buildRedeem({ delegate: true, sendTo: funder.address }),
    });

    // ----- what the chain says now ------------------------------------------
    checks.scenario("what the chain says now");
    const atAdapterAfter = await provider.fetchAddressUTxOs(record.adapter.address);
    const stillThere = atAdapterAfter.some((utxo) => outRefKey(utxo) === spentAt);
    const anyLpAtAdapter = atAdapterAfter.some((utxo) =>
      utxo.output.amount.some(
        (asset) => asset.unit.length > 56 && asset.unit.slice(0, 56) === poolPolicy,
      ),
    );
    checks.record(
      "the position UTxO is spent",
      !stillThere,
      `${spentAt} is ${stillThere ? "STILL unspent" : "no longer among the adapter's UTxOs"}`,
    );
    checks.record(
      "the adapter holds no LP of that policy any more",
      !anyLpAtAdapter,
      anyLpAtAdapter
        ? `an output at ${record.adapter.address.slice(0, 24)}... still carries ${short(poolPolicy)} LP`
        : `no ${short(poolPolicy)} LP at the adapter`,
    );

    const atWallet = await provider.fetchAddressUTxOs(walletAddress);
    const home = atWallet.find((utxo) =>
      utxo.output.amount.some(
        (asset) =>
          asset.unit.length > 56 &&
          asset.unit.slice(0, 56) === poolPolicy &&
          asset.quantity === (lp?.quantity ?? "0"),
      ),
    );
    const held = home?.output.amount.find(
      (asset) => asset.unit.length > 56 && asset.unit.slice(0, 56) === poolPolicy,
    );
    checks.record(
      "the treasury's wallet holds the LP the adapter no longer does",
      held !== undefined && held.quantity === lp?.quantity,
      home === undefined
        ? `nothing at ${walletAddress.slice(0, 24)}... carries ${short(poolPolicy)} LP`
        : `${held?.quantity} LP at ${walletAddress.slice(0, 24)}...`,
    );

    const at = await chainNowMs(provider);
    recordRedeem({
      tx: redeemHash,
      spent: spentAt,
      atMs: at,
      refusals: [noDelegate, keyAddress],
    });
    checks.pass(
      "the redemption and the refusals it demonstrated are recorded",
      `redeem = { tx: ${redeemHash.slice(0, 16)}..., spent: ${spentAt}, at: ${asDate(at)} }; ` +
        `custody.refusals = [${short(noDelegate.by)} (${noDelegate.case}), ` +
        `${short(keyAddress.by)} (${keyAddress.case})]`,
    );

    return { flow: "venue-redeem", checks: checks.checks };
  } catch (err) {
    return { flow: "venue-redeem", checks: checks.checks, error: describeError(err) };
  }
}

/** Record the redeem and the refusals it demonstrated, without disturbing the rest of the record. */
function recordRedeem(p: {
  tx: string;
  spent: string;
  atMs: number;
  refusals: CustodyRefusal[];
}): void {
  const raw = JSON.parse(readFileSync(RECORD, "utf8")) as Record<string, unknown>;
  raw.redeem = { tx: p.tx, spent: p.spent, at: new Date(p.atMs).toISOString() };
  raw.custody = { refusals: p.refusals };
  writeFileSync(
    RECORD,
    `${JSON.stringify(raw, (_key, value) => (typeof value === "bigint" ? value.toString() : value), 2)}\n`,
  );
}

/** CLI: run the flow, print every check, and exit non-zero on any failure. */
async function main(): Promise<void> {
  const report = await runVenueRedeem();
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
