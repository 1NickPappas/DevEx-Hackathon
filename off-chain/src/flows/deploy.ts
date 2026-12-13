/**
 * A **parameterized** deployment of the whole bounded-treasury stack.
 *
 * `assemble.ts` used to spell the deployment out inline with hardcoded demo
 * parameters; this module is that same deployment lifted into one function that
 * takes the configuration and returns the real addresses. `assemble.ts` calls
 * it with its own demo parameters and then proves the deployed bounds with real
 * transactions; `scripts/serve.ts` calls it with the body of `POST /api/daos`.
 *
 * What one deployment is (in the order it is built):
 *
 *   1. the **DAO stack** — the library `settings` instance (thresholds, timings,
 *      the sibling validator hashes), the library stake and proposal validators,
 *      and our `treasury_vote` fork. The treasury's stake credential pins the
 *      proposal policy and the delegation effect, so the DAO is part of the
 *      deployment: without it the wallet's stake half could never be delegated.
 *   2. the **wallet config** — a library `settings` instance whose `current`
 *      value is the M-of-N `WalletConfig` the wallet reads on every spend. It is
 *      proposable only by a `treasury_bounds_effect` pinned to an operator set,
 *      so the operator set is governed, never a bare key edit.
 *   3. our **`treasury_settings`** instance — the fee terms (beneficiary, rate
 *      in basis points) and the apply delay. Its datum predicate is the one that
 *      refuses an out-of-band deployment: a sub-floor apply delay or a fee rate
 *      outside `[0, max_fee_bps]` fails the launch transaction.
 *   4. the **smart wallet** and its **spending bounds**. Every bound is a
 *      delegated restriction (`spenders`) script, and every one is published as
 *      a **reference script** in one deploy transaction, because a wallet
 *      invokes *all* of its spenders on every spend and inlining them blows the
 *      ledger's 16384-byte limit after about two. The wallet itself is minted at
 *      a **base address** whose stake half is the treasury stake credential.
 *   5. the **treasury stake credential**, registered through its own `publish`
 *      handler (a deposit-carrying `RegisterCredential`).
 *   6. the **upgrade registry** — our `treasury_registry_settings` fork, holding
 *      the `Map<own_hash, delegate_hash>` a forwarder resolves through, with the
 *      permissionless `treasury_apply` authorizer.
 *
 * A deployment is neither instant nor idempotent: it submits ~ten transactions
 * and every deployment is a fresh instance (the settings instances are
 * one-shot-seeded). Callers that can run concurrently must serialize.
 */

import {
  applyParamsToScript,
  type Asset,
  certificate,
  type Data,
  deserializeAddress,
  guard,
  mConStr0,
  mint,
  output,
  type PartsInput,
  type PlutusScript,
  pubKeyAddress,
  referenceInput,
  resolveScriptHash,
  scriptAddress,
  serializeAddressObj,
  serializePlutusScript,
  type SlotConfig,
    spend,
    stringToHex,
    type TxInput,
  unixTimeToEnclosingSlot,
  type UTxO,
  validity,
  withdrawal,
} from "@meshsdk/core";
import {
  assetAllowListScript,
  authorizationParts,
  type Credential,
  credentialToData,
  fullRecipientAllowListScript,
  launchParts,
  lovelaceSpendingPeriodLimitScript,
  outputRefToData,
  registryFromUtxo,
  registryToData,
  type Registry,
  type ScriptAuthorizer,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  settingsScript,
  settingsScriptAddress,
  smartWalletScript,
  spendingPeriodStateToData,
  walletConfigToData,
  walletDatumToData,
  type WalletDatum,
  walletSpendRedeemer,
} from "@contracts-library/meshjs";

import { bundledBlueprint, findValidator, type Blueprint } from "../contract.js";
import {
  decodePeriodState,
  decodeSettingsDatum,
  daoTimingsOf,
  decodeTreasurySettings,
  decodeWalletConfig,
  decodeWalletSpenders,
  fetchTxIo,
  funderTxHashes,
  RecoveryError,
  toMeshData,
  type TxIo,
} from "./chain-recover.js";
import {
  type Checks,
} from "./checks.js";
import {
  DEMO_PHASES,
  daoStackFrom,
  daoStackParts,
  delegationEffect,
  type DaoStack,
  launchDao,
  registerScriptCredential,
  rewardAddressOf,
  scriptCred,
  stakeRegistrationPart,
  treasuryStakeScript,
  useValidator,
} from "./dao-round.js";
import {
  type Account,
  buildWith,
  type ChainProvider,
  confirmedUtxo,
  devnetEpochMs,
  landTx,
  NETWORK_ID,
  newTxBuilder,
  type PartsOrNow,
  partsAt,
  PhantomUtxo,
  scriptOutputOf,
  spendableUtxos,
} from "./chain.js";
import { type DirectoryEntry, entriesAtIndex, type IndexDatum } from "./entry.js";
import { failingScript, firstLine } from "./refusal.js";

// ------------------------------------------------------------------ constants

/** The wallet's identifying NFT asset name. */
export const WALLET_TOKEN_NAME = stringToHex("treasury");
/** Lovelace carried by every published reference-script UTxO (comfortably above min-UTxO). */
export const REF_SCRIPT_COIN = "50000000";

/**
 * The float `ensureLovelace` insists the funder hold *above* a deployment's
 * reference scripts. It is not spent: it is the slack that lets a rejected
 * transaction be retried, or a fee land above its estimate, without a mid-run
 * top-up that a public network cannot serve. Zero is legal and still completes -
 * there is then no slack at all - so a caller with a small funder can trim it
 * (`DeployOptions.reserveLovelace`, `DEMO_RESERVE_ADA` in the demo boot).
 */
export const DEPLOY_RESERVE_LOVELACE = 200_000_000n;
/** The ledger's maximum transaction size, in bytes. */
export const MAX_TX_BYTES = 16_384;
/** Lovelace the wallet's own UTxO carries at mint: its datum lists every bound. */
export const WALLET_MIN_COIN = 5_000_000n;

/**
 * What a directory entry parks. Deliberately unspendable (`treasury_index`'s
 * `spend` fails), so this is a permanent cost per DAO rather than a float. 2 ADA
 * is not enough: the entry carries a native asset and a 32-byte inline datum, and
 * the ledger asks 2_021_390 for exactly that, so this leaves headroom.
 */
export const INDEX_MIN_COIN = 3_000_000n;
/**
 * Lovelace locked in our fee-terms (`treasury_settings`) UTxO. Same reason as
 * `CONFIG_MIN_LOVELACE` below: the `Propose` continuation carries the same value
 * with a larger datum (`next = Some(terms)`), so the instance has to start clear
 * of that continuation's min-UTxO (~1.59 ADA here). The library's 1.5 ADA
 * default is under it, and a fee-terms change could then never be queued at all.
 */
export const SETTINGS_MIN_LOVELACE = 3_000_000n;
/**
 * Lovelace locked in the wallet-config settings UTxO. The `Propose`
 * continuation carries the same value with a larger datum (`next = Some(...)`),
 * so the instance must start clear of that continuation's min-UTxO - otherwise a
 * would-be change could never be queued at all.
 */
export const CONFIG_MIN_LOVELACE = 3_000_000n;
/** Lovelace locked in the registry UTxO (same reason: its `Propose` grows the datum). */
export const REGISTRY_MIN_LOVELACE = 3_000_000n;
/**
 * UTxOs a deployment parks as **one-shot seeds**: the wallet's own, and one per
 * launched instance (the DAO settings, the wallet config, our fee terms, the
 * upgrade registry). Every one is chosen from a single chain read taken before
 * the deployment builds anything, so a funder with fewer free UTxOs than this
 * cannot deploy at all.
 */
export const DEPLOY_SEED_COUNT = 5;
/**
 * The least a seed may hold. The wallet's seed pays for the wallet (5 ADA), the
 * directory entry (3 ADA) and a fee; an instance seed pays for its instance's
 * min-UTxO (3 ADA). The rest comes back to the funder as change.
 */
export const DEPLOY_SEED_MIN_LOVELACE = 10_000_000n;
/** The devnet's `keyDeposit`, stated on the treasury stake credential's registration. */
export const KEY_DEPOSIT = 2_000_000n;
/** The registry's timelock floor, mirrored from `treasury/registry_settings.min_apply_delay`. */
export const REGISTRY_MIN_APPLY_DELAY_MS = 60_000;

// -------------------------------------------------------------------- the body

/** The `POST /api/daos` body: one field per deployment parameter. */
export interface DaoConfig {
  /** M of N: the wallet's signature floor. */
  threshold: number;
  /** Operator payment key hashes (hex, 28 bytes each). */
  operators: string[];
  /** Recipients the treasury may pay: bech32 addresses, or 28-byte credential hashes. */
  recipients: string[];
  /** Lovelace per epoch (the ADA epoch cap). */
  adaCap: number;
  /** Per-asset epoch caps: `unit` = policy id + asset name (hex). */
  assets: { unit: string; cap: number }[];
  /** The service fee, in basis points. */
  feeBps: number;
  /** The fee beneficiary's key hash (hex, 28 bytes). */
  feeBeneficiary: string;
  /** The mandatory timelock before a settings change applies, in seconds. */
  applyDelaySecs: number;
  /**
   * The poll's phase lengths, in milliseconds. Written into the DAO settings
   * instance's `DaoSettings` datum at launch, so they are part of the deployed
   * configuration - the proposal validator enforces them on every round. Omitted,
   * the deployment uses `proposalTimings()`: the `DEMO_PROPOSAL_PHASES_MS`
   * override when it is set, else the network's own default (`dao-round.ts`).
   */
  phases?: { draft: number; voting: number; tally: number };
}

/** The addresses a deployment publishes, in the shape the API reports them. */
export interface DeploymentAddresses {
  /** Our `treasury_settings` instance: the governed fee terms and apply delay. */
  settings: string;
  /** The smart wallet's base address (payment = the wallet script, stake = the stake credential). */
  wallet: string;
  /** The treasury stake credential's reward account. */
  stakeCredential: string;
  /** The library proposal validator's address. */
  proposal: string;
  /** Our `treasury_vote` fork's address. */
  vote: string;
  /** The directory entry's address (`treasury_index`): where this DAO is discoverable. */
  index: string;
  /** The upgrade registry instance. */
  registry: string;
}

/**
 * A `POST /api/daos` body, parsed: only the fields it actually named, each one
 * checked structurally. `{}` parses - every field is optional, and the demo
 * defaults fill the rest (`demoDaoConfig`).
 */
export type ConfigParse =
  | { ok: true; config: Partial<DaoConfig> }
  | { ok: false; error: string; detail?: string };

const HEX = /^[0-9a-fA-F]*$/;
const HASH_28 = /^[0-9a-fA-F]{56}$/;
/** A Cardano address (bech32): `addr`/`addr_test` + the data part. */
const ADDRESS = /^addr(_test)?1[02-9ac-hj-np-z]+$/;

const isInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Validate a `POST /api/daos` body **structurally** and nothing more.
 *
 * Every field is optional, and only the fields the body names come back: `{}`
 * is a valid body (the demo defaults fill the rest, see `demoDaoConfig`). This
 * deliberately does *not* police the settings validator's own rules: a zero or
 * sub-floor apply delay, a fee rate outside the band, or a non-positive cap are
 * all let through to the chain, which refuses them with the script hash that
 * refused (the API surfaces that as a 502). A refused deployment is the
 * contract doing its job, not a malformed request.
 */
export function parseDaoConfig(body: unknown): ConfigParse {
  const fail = (error: string, detail?: string): ConfigParse => ({
    ok: false,
    error,
    detail,
  });
  if (!isObject(body)) {
    return fail("the body must be a JSON object", `got ${JSON.stringify(body)}`);
  }

  const { threshold, operators, recipients, adaCap, assets, feeBps, feeBeneficiary, applyDelaySecs, phases } =
    body;
  const config: Partial<DaoConfig> = {};

  if (operators !== undefined) {
    if (!Array.isArray(operators) || operators.length === 0) {
      return fail("operators must be a non-empty array of payment key hashes");
    }
    const operatorHashes: string[] = [];
    for (const operator of operators) {
      if (typeof operator !== "string" || !HASH_28.test(operator)) {
        return fail(
          "every operator must be a 28-byte payment key hash, hex",
          `got ${JSON.stringify(operator)}`,
        );
      }
      operatorHashes.push(operator.toLowerCase());
    }
    config.operators = operatorHashes;
  }

  if (threshold !== undefined) {
    if (!isInteger(threshold) || threshold < 1) {
      return fail("threshold must be an integer of at least 1", `got ${JSON.stringify(threshold)}`);
    }
    config.threshold = threshold;
  }
  // The floor is relative, so it is only checkable when both sides are named;
  // a body that names one and defaults the other is checked after the merge.
  if (
    config.threshold !== undefined &&
    config.operators !== undefined &&
    config.threshold > config.operators.length
  ) {
    return fail(
      "threshold cannot exceed the number of operators",
      `threshold ${config.threshold} of ${config.operators.length} operators`,
    );
  }

  if (recipients !== undefined) {
    if (!Array.isArray(recipients)) {
      return fail("recipients must be an array");
    }
    for (const recipient of recipients) {
      if (typeof recipient !== "string" || (!HASH_28.test(recipient) && !ADDRESS.test(recipient))) {
        return fail(
          "every recipient must be a 28-byte credential hash (hex) or a bech32 address",
          `got ${JSON.stringify(recipient)}`,
        );
      }
    }
    config.recipients = recipients as string[];
  }

  if (adaCap !== undefined) {
    if (!isInteger(adaCap)) {
      return fail("adaCap must be an integer number of lovelace", `got ${JSON.stringify(adaCap)}`);
    }
    config.adaCap = adaCap;
  }

  if (assets !== undefined) {
    if (!Array.isArray(assets)) {
      return fail("assets must be an array of { unit, cap }");
    }
    const assetCaps: { unit: string; cap: number }[] = [];
    for (const asset of assets) {
      if (!isObject(asset)) {
        return fail("every asset must be an object { unit, cap }", `got ${JSON.stringify(asset)}`);
      }
      const { unit, cap } = asset;
      if (
        typeof unit !== "string" ||
        unit.length < 56 ||
        unit.length % 2 !== 0 ||
        !HEX.test(unit)
      ) {
        return fail(
          "every asset unit must be a policy id (28 bytes) plus an optional asset name, hex",
          `got ${JSON.stringify(unit)}`,
        );
      }
      if (!isInteger(cap)) {
        return fail(
          "every asset cap must be an integer in that asset's smallest unit",
          `${unit}: got ${JSON.stringify(cap)}`,
        );
      }
      assetCaps.push({ unit: unit.toLowerCase(), cap });
    }
    config.assets = assetCaps;
  }

  if (feeBps !== undefined) {
    if (!isInteger(feeBps) || feeBps < 0) {
      return fail("feeBps must be a non-negative integer", `got ${JSON.stringify(feeBps)}`);
    }
    config.feeBps = feeBps;
  }
  if (feeBeneficiary !== undefined) {
    if (typeof feeBeneficiary !== "string" || !HASH_28.test(feeBeneficiary)) {
      return fail(
        "feeBeneficiary must be a 28-byte key hash, hex",
        `got ${JSON.stringify(feeBeneficiary)}`,
      );
    }
    config.feeBeneficiary = feeBeneficiary.toLowerCase();
  }
  if (applyDelaySecs !== undefined) {
    if (!isInteger(applyDelaySecs) || applyDelaySecs < 0) {
      return fail(
        "applyDelaySecs must be a non-negative integer",
        `got ${JSON.stringify(applyDelaySecs)}`,
      );
    }
    config.applyDelaySecs = applyDelaySecs;
  }

  if (phases !== undefined) {
    if (!isObject(phases)) {
      return fail("phases must be an object { draft, voting, tally }", `got ${JSON.stringify(phases)}`);
    }
    const parsed: Partial<NonNullable<DaoConfig["phases"]>> = {};
    for (const field of ["draft", "voting", "tally"] as const) {
      const value = phases[field];
      if (value === undefined) continue;
      if (!isInteger(value) || value <= 0) {
        return fail(
          `phases.${field} must be a positive number of milliseconds`,
          `got ${JSON.stringify(value)}`,
        );
      }
      parsed[field] = value;
    }
    config.phases = parsed as DaoConfig["phases"];
  }

  return { ok: true, config };
}

// ------------------------------------------------------------- the demo defaults

/** Lovelace the demo default lets one epoch move out of the treasury. */
export const DEMO_ADA_CAP = 50_000_000;
/** The demo default's governed service-fee rate, in basis points. */
export const DEMO_FEE_BPS = 200;
/**
 * The demo default's apply delay, in seconds: the **legal floor** the settings
 * validator enforces (`on-chain/lib/treasury/settings.ak`'s `min_apply_delay`,
 * 60 000 ms). A shorter one is refused by the chain at launch.
 */
export const DEMO_APPLY_DELAY_SECS = 60;

/**
 * The demo defaults a body that names nothing gets: a working treasury, from
 * the funder's own key alone.
 *
 * Everything is derived from the key the service already holds, so nothing is
 * hardcoded and the treasury is operable by whoever holds that key:
 *
 *  - **1-of-1 operators** - the funder's own payment key hash, so the funder
 *    meets the wallet's signature floor alone;
 *  - the **recipient allow-list** names the funder's own addresses, in both
 *    spellings its key hash expands to (the script address and the enterprise
 *    address, `recipientAddresses`) *plus* its base address: a strict
 *    allow-list has to admit the payer's own change, and the service-fee output
 *    is paid to the beneficiary's enterprise address;
 *  - the **fee beneficiary** is that same key hash, and the rate is the
 *    in-band 200 bps the fee-rate cap admits;
 *  - `applyDelaySecs` is the 60 s floor, and the phases are `DEMO_PHASES` (the
 *    smallest a full round closes in), so a round finishes in minutes.
 *
 * One property to know before spending against it: the fee-rate cap counts
 * *everything* the beneficiary receives, the payer's own change included, so a
 * treasury whose beneficiary is also the payer refuses every spend
 * (`treasury/fee_cap.fee_within_rate`). The walkthrough's own steps - a deposit
 * (no spender runs), a poll and a delegation - are unaffected; a spend wants a
 * beneficiary distinct from whoever pays it.
 */
export function demoDaoConfig(p: { keyHash: string; address: string }): DaoConfig {
  return {
    threshold: 1,
    operators: [p.keyHash.toLowerCase()],
    recipients: [p.keyHash.toLowerCase(), p.address],
    adaCap: DEMO_ADA_CAP,
    assets: [],
    feeBps: DEMO_FEE_BPS,
    feeBeneficiary: p.keyHash.toLowerCase(),
    applyDelaySecs: DEMO_APPLY_DELAY_SECS,
    phases: {
      draft: DEMO_PHASES.draftLength,
      voting: DEMO_PHASES.votingLength,
      tally: DEMO_PHASES.tallyLength,
    },
  };
}

/**
 * A parsed body on top of a complete configuration, **field by field**: a field
 * the body named wins, everything else keeps the default. `phases` merges one
 * key at a time, so a body may name only the tally window.
 *
 * The relative floor is re-checked here because the two sides can come from
 * different places (`{threshold: 2}` over a 1-operator default).
 */
export function mergeDaoConfig(
  defaults: DaoConfig,
  provided: Partial<DaoConfig>,
): { ok: true; config: DaoConfig } | { ok: false; error: string; detail?: string } {
  const config: DaoConfig = {
    ...defaults,
    ...provided,
    phases:
      defaults.phases === undefined && provided.phases === undefined
        ? undefined
        : { ...defaults.phases, ...provided.phases } as DaoConfig["phases"],
  };
  if (config.threshold > config.operators.length) {
    return {
      ok: false,
      error: "threshold cannot exceed the number of operators",
      detail: `threshold ${config.threshold} of ${config.operators.length} operators`,
    };
  }
  return { ok: true, config };
}

// --------------------------------------------------------------- small helpers

/** `amount` with `subtract`'s quantities (summed per unit) removed. */
export function subtractAssets(amount: Asset[], subtract: Asset[]): Asset[] {
  return amount.map((a) => {
    const total = subtract
      .filter((x) => x.unit === a.unit)
      .reduce((acc, x) => acc + BigInt(x.quantity), 0n);
    return { unit: a.unit, quantity: (BigInt(a.quantity) - total).toString() };
  });
}

/** The end of the `[start, end)` period containing `time`. */
export function periodEnd(time: number, interval: number): number {
  return (Math.floor(time / interval) + 1) * interval;
}

/**
 * A validity window for one stateful spend: both bounds inside one cap period.
 *
 * The epoch caps charge a spend to a fixed `[start, end)` period of `interval`
 * ms and require the transaction's *whole* validity interval inside it, so a
 * window that straddles a boundary is refused outright - which a fixed
 * "now, plus a hundred slots" window does roughly one run in six. Start at the
 * slot holding `nowMs` and end at the earlier of `spanMs` later and the period
 * end. Ending exactly on the boundary is inside the period: the ledger's upper
 * bound is exclusive, and the script admits `upper <= period`.
 */
export function capPeriodWindow(
  slotConfig: SlotConfig,
  nowMs: number,
  interval: number,
  spanMs = 30_000,
): { validFrom: number; validUntil: number } {
  const slot = unixTimeToEnclosingSlot(nowMs, slotConfig);
  const validFrom =
    slotConfig.zeroTime + (slot - slotConfig.zeroSlot) * slotConfig.slotLength;
  return {
    validFrom,
    validUntil: Math.min(validFrom + spanMs, periodEnd(validFrom, interval)),
  };
}

/** `txHash#outputIndex`, the key the builder names an input by. */
export function outRefKey(utxo: UTxO): string {
  return `${utxo.input.txHash.toLowerCase()}#${utxo.input.outputIndex}`;
}

/** A script in the shape every builder here takes. */
export function script(code: string): PlutusScript {
  return { code, version: "V3" };
}

/**
 * One of our validators' compiled code.
 *
 * The blueprint is data: a driver passes the one it has (`ChainContext.blueprint`),
 * and a caller that names none gets the copy this build carries.
 */
export function validatorCode(
  suffix: string,
  blueprint: Blueprint | null = bundledBlueprint,
): string {
  if (blueprint === null) {
    throw new Error(
      "No blueprint: run `just -f on-chain/Justfile build` first, or pass the " +
        "compiled one to the flow.",
    );
  }
  return findValidator(blueprint, suffix);
}

/**
 * Sign with several accounts (partial signatures) and submit.
 *
 * A Node `MeshWallet` submits itself - and clears its 10 s UTxO cache doing so,
 * which is why it is preferred; a wallet that cannot submit goes through the
 * provider.
 */
export async function submitSigned(
  provider: ChainProvider,
  accounts: Account[],
  tx: string,
): Promise<string> {
  let signed = tx;
  for (const account of accounts) {
    signed = await account.wallet.signTx(signed, true);
  }
  const own = accounts[0]!.wallet.submitTx;
  return own === undefined ? await provider.submitTx(signed) : await own.call(accounts[0]!.wallet, signed);
}

/** Our `TreasurySettings` datum: `{ apply_delay, fee: { beneficiary, rate_bps } }`. */
export function treasurySettingsData(
  applyDelay: number,
  beneficiary: Credential,
  rateBps: number,
): Data {
  return mConStr0([applyDelay, mConStr0([credentialToData(beneficiary), rateBps])]);
}

/**
 * The addresses a recipient may be paid at.
 *
 * A bech32 address is taken verbatim: the on-chain `full_recipient_allow_list`
 * matches *full* addresses (payment and stake credential), so an address is the
 * most precise thing a caller can give. A bare 28-byte hash names a credential
 * without its kind, so it is admitted as **both** an enterprise key address and
 * an enterprise script address - the two readings of "a script or verification
 * key hash", over one and the same 28 bytes.
 */
export function recipientAddresses(recipients: string[]): string[] {
  const addresses: string[] = [];
  for (const recipient of recipients) {
    if (HASH_28.test(recipient)) {
      const hash = recipient.toLowerCase();
      addresses.push(serializeAddressObj(scriptAddress(hash), NETWORK_ID));
      addresses.push(serializeAddressObj(pubKeyAddress(hash), NETWORK_ID));
    } else {
      addresses.push(recipient);
    }
  }
  return [...new Set(addresses)];
}

// -------------------------------------------------------- bounds (spenders)

/**
 * The accumulators the stateful bounds carry: lovelace and each asset's
 * quantity, moved in the period they are charged to.
 */
export interface PeriodSpend {
  ada: bigint;
  /** Unit (`policyId + name`) -> quantity moved. */
  assets: Record<string, bigint>;
}

/** The wallet datum's state: the period the accumulators belong to. */
export interface WalletState extends PeriodSpend {
  /** End (POSIX ms) of the period the accumulators are charged to; 0 = never spent. */
  period: number;
}

/** One spending bound, before its script is published. */
export interface Bound {
  /** Name used in logs, and the label of the UTxO that publishes it. */
  tag: string;
  script: PlutusScript;
  /** The datum entry this bound stores once `moved` has been charged in `period`. */
  next(period: number, moved: PeriodSpend): Data;
}

export interface Spender extends Bound {
  ref: RefScript;
}

/** What a bound-building callback is given: the deployed wallet's own parameters. */
export interface BoundContext {
  wallet: Credential;
  walletTokenName: string;
  /** The `treasury_settings` instance's policy, for the fee-rate cap. */
  treasuryPolicy: string;
  /** The epoch period, in milliseconds. */
  interval: number;
  /** The compiled blueprint the parameterised bounds come from. */
  blueprint?: Blueprint | null;
}

/**
 * The bounds the configuration names: the recipient allow-list, the ADA epoch
 * cap, the asset allow-list, one per-asset epoch cap each, and the service-fee
 * rate cap. Nothing else is attached - a bound the community did not configure
 * is not one this deployment can claim.
 */
export function boundsFor(config: DaoConfig, ctx: BoundContext): Bound[] {
  const bounds: Bound[] = [
    {
      tag: "recipient allow-list",
      script: fullRecipientAllowListScript({
        wallet: ctx.wallet,
        walletTokenName: ctx.walletTokenName,
        allowed: recipientAddresses(config.recipients),
      }),
      next: () => 0,
    },
    {
      tag: "ADA epoch cap",
      script: lovelaceSpendingPeriodLimitScript({
        wallet: ctx.wallet,
        walletTokenName: ctx.walletTokenName,
        interval: ctx.interval,
        maxSpend: config.adaCap,
      }),
      next: (period, moved) =>
        spendingPeriodStateToData({ period, accSpend: Number(moved.ada) }),
    },
    {
      tag: "asset allow-list",
      script: assetAllowListScript({
        wallet: ctx.wallet,
        walletTokenName: ctx.walletTokenName,
        allowed: config.assets.map(({ unit }) => [
          unit.slice(0, 56),
          [unit.slice(56)],
        ] as [string, string[]]),
      }),
      next: () => 0,
    },
  ];

  for (const { unit, cap } of config.assets) {
    const policy = unit.slice(0, 56);
    const name = unit.slice(56);
    bounds.push({
      tag: `per-asset epoch cap (${unit.slice(0, 12)}...)`,
      script: script(
        applyParamsToScript(
          validatorCode("asset_period_limit.withdraw", ctx.blueprint),
          [
            credentialToData(ctx.wallet),
            ctx.walletTokenName,
            ctx.interval,
            policy,
            name,
            cap,
          ],
          "Mesh",
        ),
      ),
      next: (period, moved) =>
        mConStr0([period, Number(moved.assets[unit] ?? 0n)]),
    });
  }

  bounds.push({
    tag: "service-fee rate cap",
    script: script(
      applyParamsToScript(
        validatorCode("treasury_fee_cap.withdraw", ctx.blueprint),
        [credentialToData(ctx.wallet), ctx.walletTokenName, ctx.treasuryPolicy, SETTINGS_TOKEN_NAME],
        "Mesh",
      ),
    ),
    next: () => 0,
  });

  return bounds;
}

// ------------------------------------------------------- reference scripts

/** A script published as a reference-script UTxO, with what MeshJS needs to read it back. */
export interface RefScript {
  script: PlutusScript;
  hash: string;
  utxo: UTxO;
}

/**
 * MeshJS's reference form of a script. The UTxO is passed whole, so MeshJS reads
 * the script back from it (`utxo.scriptRef`) and cross-checks the version and
 * hash we state, failing loudly on any mismatch.
 */
export function refSource(ref: RefScript) {
  return { reference: ref.utxo, version: ref.script.version, scriptHash: ref.hash };
}

/**
 * Script bytes one publish transaction may carry. The scripts' own bytes count
 * towards a transaction's 16384-byte size, so a wallet with several per-asset
 * caps needs more than one publish transaction; the budget leaves room for the
 * transaction's inputs, outputs and fee.
 */
export const PUBLISH_BUDGET_BYTES = 14_000;

/**
 * Publish every script as a reference-script UTxO, one output each, in as many
 * transactions as the ledger's size limit requires. `keepUnspent` holds out refs
 * the payer must not spend (the wallet's one-shot seed, which the mint needs
 * later). The refs come back in the order they were given.
 */
export async function publishRefScripts(
  provider: ChainProvider,
  payer: Account,
  scripts: { tag: string; script: PlutusScript }[],
  keepUnspent: string[] = [],
  log: (message: string) => void = console.log,
): Promise<RefScript[]> {
  const batches: { tag: string; script: PlutusScript }[][] = [];
  let batch: { tag: string; script: PlutusScript }[] = [];
  let bytes = 0;
  for (const entry of scripts) {
    const size = entry.script.code.length / 2;
    if (batch.length > 0 && bytes + size > PUBLISH_BUDGET_BYTES) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(entry);
    bytes += size;
  }
  if (batch.length > 0) batches.push(batch);

  const refs: RefScript[] = [];
  // Outputs published by an earlier batch are at the payer's address too, so a
  // later batch's input selection would happily spend one - and then every
  // reference input pointing at it (the mint's, above all) names a UTxO that no
  // longer exists. They are reserved from the moment they are published.
  const reserved = new Set(keepUnspent);
  for (const group of batches) {
    const parts: PartsInput = group.map(({ tag, script }) =>
      output({
        label: tag,
        address: payer.address,
        value: [{ unit: "lovelace", quantity: REF_SCRIPT_COIN }],
        scriptRef: script,
      }),
    );
    // Read from the chain on every attempt, never the wallet's cache: the point
    // of a rebuild is to pick from an input set the store has caught up with.
    // The batch's own size, captured inside the builder: `landTx` returns the
    // hash, and a retry rebuilds, so the last attempt is the one that landed.
    let bytesOnWire = 0;
    const hash = await landTx(
      provider,
      `publish ${group.length} reference script(s)`,
      async () => {
        const tx = await buildWith(
          provider,
          payer,
          parts,
          spendableUtxos(await provider.fetchAddressUTxOs(payer.address)).filter(
            (u) => !reserved.has(outRefKey(u)),
          ),
        );
        bytesOnWire = tx.length / 2;
        return tx;
      },
      [payer],
      log,
    );

    const published = await provider.fetchUTxOs(hash);
    let total = 0;
    for (const { tag, script } of group) {
      const scriptHash = resolveScriptHash(script.code, script.version);
      const utxo = published.find(
        (u) => u.output.scriptHash?.toLowerCase() === scriptHash,
      );
      if (!utxo) {
        throw new Error(
          `no published reference script "${tag}" (${scriptHash}) in ${hash}`,
        );
      }
      const size = (utxo.output.scriptRef?.length ?? 0) / 2;
      total += size;
      log(`  published "${tag}" - ${size} bytes at ${outRefKey(utxo)}`);
      refs.push({ script, hash: scriptHash, utxo });
      reserved.add(outRefKey(utxo));
    }
    log(
      `  (${group.length} reference scripts, ${total} bytes, in ${hash.slice(0, 16)}...; ` +
        `${bytesOnWire} bytes on the wire, ledger limit ${MAX_TX_BYTES})`,
    );
  }
  return refs;
}

// ------------------------------------------------------------------ the wallet

export interface Wallet {
  /** The wallet's own script, published as a reference script. */
  ref: RefScript;
  address: string;
  spenders: Spender[];
  /** The wallet UTxO being spent, re-read after every accepted spend. */
  utxo: UTxO;
  /** The accumulators its current UTxO's datum stores. */
  state: WalletState;
}

/** The wallet datum listing every bound with its accumulator. */
export function walletDatumFor(
  spenders: Spender[],
  period: number,
  moved: PeriodSpend,
): WalletDatum {
  return {
    spenders: spenders.map((s) => ({
      scriptHash: s.ref.hash,
      data: s.next(period, moved),
    })),
    depositors: [],
  };
}

/**
 * The accumulators a wallet datum stores, keyed back to the bounds that own
 * them: the ADA cap's own period and spend, and each per-asset cap's.
 *
 * `stored` is what `decodeWalletSpenders` read off the wallet's UTxO, so this is
 * how a caller reads the state the chain holds without having written it.
 */
export function walletStateOf(
  spenders: Spender[],
  stored: { scriptHash: string; data: unknown }[],
  assets: { unit: string }[],
): WalletState {
  // `boundsFor` names each per-asset cap by the unit's first twelve hex chars,
  // so the tag is what ties a spender back to the asset it limits.
  const unitOfTag = new Map(
    assets.map(({ unit }) => [`per-asset epoch cap (${unit.slice(0, 12)}...)`, unit]),
  );
  let state: WalletState = { period: 0, ada: 0n, assets: {} };
  for (const spender of spenders) {
    const data = stored.find(
      (s) => s.scriptHash.toLowerCase() === spender.ref.hash.toLowerCase(),
    )?.data;
    if (data === undefined) continue;
    if (spender.tag === "ADA epoch cap") {
      const parsed = decodePeriodState(data);
      if (parsed !== null) {
        state = { ...state, period: parsed.period, ada: BigInt(parsed.accSpend) };
      }
      continue;
    }
    const unit = unitOfTag.get(spender.tag);
    const parsed = unit === undefined ? null : decodePeriodState(data);
    if (unit !== undefined && parsed !== null) {
      state = { ...state, assets: { ...state.assets, [unit]: BigInt(parsed.accSpend) } };
    }
  }
  return state;
}

/** Label of the wallet's continuation output, which the redeemers point at. */
export const WALLET_OUTPUT = "wallet";

/** The label the directory entry is built under. */
export const INDEX_OUTPUT = "index";

/**
 * Mirror of the library's `walletMintParts`, with three differences:
 *
 *  - every delegated script is registered by a **reference-script witness**
 *    instead of an inlined one, so minting stays under the size limit however
 *    many bounds the wallet carries. Each referenced UTxO is also a reference
 *    input, as the ledger requires for a reference witness. The wallet's own
 *    script is still inlined (a script published in this transaction cannot
 *    witness it);
 *  - the wallet output sits at `walletAddress`, not at the library's
 *    `smartWalletScriptAddress`. The library passes no stake credential, i.e. an
 *    **enterprise** address whose ada can never be delegated; this deployment
 *    passes the treasury stake credential, so the wallet sits at a base address
 *    whose stake is the DAO's to move;
 *  - a **directory entry** is minted alongside the wallet NFT (`treasury_index`).
 *    It has to be this transaction: that policy requires the treasury NFT to be
 *    minted with it, which is what stops an entry existing without a deployment
 *    behind it.
 */
export function walletMintPartsWithReferences(p: {
  script: PlutusScript;
  walletTokenName: string;
  seedUtxo: UTxO;
  datum: WalletDatum;
  admin: Credential;
  spenders: RefScript[];
  /** Where the wallet's own script is published as a reference script. */
  refAddress: string;
  /** The wallet's address: the deployment's base address, not the library's. */
  walletAddress: string;
  /** The directory entry this deployment publishes; see `treasury_index`. */
  index: { script: PlutusScript; address: string; datum: Data };
}): PartsInput {
  const policyId = resolveScriptHash(p.script.code, p.script.version);
  // The entry's asset name is the seed's transaction id, which satisfies the
  // policy's one-shot rule for free: the seed UTxO is spent below, and an input
  // can be spent only once - so the name is globally unique and cannot be
  // re-minted later.
  const indexPolicy = resolveScriptHash(p.index.script.code, p.index.script.version);
  const indexUnit = indexPolicy + p.seedUtxo.input.txHash;
  return [
    authorizationParts(p.admin, undefined),
    p.spenders.map((ref) =>
      certificate.stakeRegistration({
        stake: { type: "SCRIPT", value: ref.hash },
        witness: {
          plutus: refSource(ref),
          redeemer: { data: mConStr0([]) },
        },
      }),
    ),
    mint.plutus({
      script: p.script,
      redeemer: {
        data: (tx) => mConStr0([tx.output(WALLET_OUTPUT)]),
      },
      assets: { [p.walletTokenName]: 1n },
    }),
    spend.pubKey({ utxo: p.seedUtxo }),
    output({
      label: WALLET_OUTPUT,
      address: p.walletAddress,
      value: {
        lovelace: WALLET_MIN_COIN,
        [policyId + p.walletTokenName]: 1n,
      },
      datum: { type: "inline", data: walletDatumToData(p.datum) },
    }),
    // The directory entry, and it has to ride in *this* transaction: the policy
    // requires the treasury NFT to be minted alongside it, which is what stops
    // an entry existing without a deployment behind it.
    mint.plutus({
      script: p.index.script,
      redeemer: { data: mConStr0([]) },
      // The name only: `mint.plutus` prepends the policy, as it does for the
      // wallet's own NFT above. The full unit is only for output values.
      assets: { [p.seedUtxo.input.txHash]: 1n },
    }),
    output({
      label: INDEX_OUTPUT,
      address: p.index.address,
      value: { lovelace: INDEX_MIN_COIN, [indexUnit]: 1n },
      datum: { type: "inline", data: p.index.datum },
    }),
    // The wallet's own script, so every spend can witness it by reference.
    output({
      label: "wallet-ref",
      address: p.refAddress,
      value: [{ unit: "lovelace", quantity: REF_SCRIPT_COIN }],
      scriptRef: p.script,
    }),
    ...p.spenders.map((ref) => referenceInput({ utxo: ref.utxo })),
  ];
}

/** Whether a script witness rides inlined in the transaction or by reference. */
export type ScriptMode = "reference" | "inline";

/**
 * Mirror of the library's `walletSpendParts`, with one difference: the wallet's
 * own script and every spender's withdraw-0 invocation are witnessed by
 * **reference script**, so the transaction carries no script bytes. Every
 * referenced UTxO is a reference input; the settings UTxO (the M-of-N config)
 * is read the same way. `mode: "inline"` reproduces the library's shape exactly,
 * which is how the run measures what the reference form saves.
 *
 * Coverage is checked as the library's `assertScriptsCover` does: a spender in
 * the datum with no published script fails here, before anything is submitted.
 *
 * Lives here rather than in a script because the venue's own order flow spends
 * the treasury's wallet the same way: the flagship's six bounds do not fit
 * inlined under the ledger's 16384-byte limit, so any real spend of that wallet
 * has to be built exactly this way.
 */
export function walletSpendPartsWithReferences(p: {
  wallet: RefScript;
  walletUtxo: UTxO;
  settingsUtxo: UTxO;
  datum: WalletDatum;
  payoutAddress: string;
  payoutAmount: Asset[];
  /** The payout's inline datum, for a payout that composes with another protocol. */
  payoutDatum?: Data;
  changeAmount: Asset[];
  signers: string[];
  spenders: Spender[];
  validFrom: number;
  validUntil: number;
  mode: ScriptMode;
}): PartsInput {
  const covered = new Set(p.spenders.map((s) => s.ref.hash));
  for (const { scriptHash } of p.datum.spenders) {
    if (!covered.has(scriptHash)) {
      throw new Error(
        `Missing spender script for ${scriptHash}: every script in the wallet ` +
          `datum must be published as a reference script so it can run.`,
      );
    }
  }

  const walletWitness =
    p.mode === "reference"
      ? refSource(p.wallet)
      : { code: p.wallet.script.code, version: p.wallet.script.version };
  return [
    p.signers.map((keyHash) => guard.pubKey({ keyHash })),
    p.spenders.map((s) =>
      withdrawal.plutus({
        script:
          p.mode === "reference"
            ? refSource(s.ref)
            : { code: s.script.code, version: s.script.version },
        redeemer: { data: mConStr0([]) },
        amount: 0n,
        // Named so a rejection names the bound that refused it.
        label: s.tag,
      }),
    ),
    validity({ from: p.validFrom, until: p.validUntil }),
    spend.plutus({
      utxo: p.walletUtxo,
      script: walletWitness,
      redeemer: { data: walletSpendRedeemer() },
    }),
    referenceInput({ utxo: p.settingsUtxo }),
    ...(p.mode === "reference"
      ? [
          referenceInput({ utxo: p.wallet.utxo }),
          ...p.spenders.map((s) => referenceInput({ utxo: s.ref.utxo })),
        ]
      : []),
    output({
      address: p.payoutAddress,
      value: p.payoutAmount,
      ...(p.payoutDatum === undefined
        ? {}
        : { datum: { type: "inline", data: p.payoutDatum } }),
    }),
    output({
      label: WALLET_OUTPUT,
      address: p.walletUtxo.output.address,
      value: p.changeAmount,
      datum: { type: "inline", data: walletDatumToData(p.datum) },
    }),
  ] as PartsInput;
}

// ------------------------------------------------------------------ the deploy

/** The `treasury_settings` instance a deployment launches. */
export interface DeployedSettings {
  script: PlutusScript;
  policy: string;
  address: string;
  utxo: UTxO;
  /** The governed apply delay, in milliseconds (the value in the datum). */
  applyDelayMs: number;
}

/** The wallet-config settings instance a deployment launches. */
export interface DeployedConfig {
  script: PlutusScript;
  policy: string;
  address: string;
  utxo: UTxO;
  datum: SettingsDatum;
  /** The timelock this instance was deployed with, in milliseconds. */
  applyDelayMs: number;
}

/** The upgrade registry instance a deployment launches. */
export interface DeployedRegistry {
  script: PlutusScript;
  mintScript: PlutusScript;
  policy: string;
  address: string;
  utxo: UTxO;
  /** The `Map<own_hash, delegate_hash>` the instance holds. */
  modules: Map<string, string>;
}

/** Everything one deployment built, in the shape the flows and the service need. */
export interface DeployedTreasury {
  /** The transactions this run submitted, in order (empty for an adopted one). */
  txIds: string[];
  provider: ChainProvider;
  /**
   * Whether this run deployed it or adopted one already on-chain. An adopted
   * deployment is checked against the chain field by field (see
   * `adoptTreasury`), and nothing is submitted to produce it.
   */
  adopted: boolean;
  /** The account that paid and signed every deployment transaction. */
  funder: Account;
  /** The deployed DAO stack (library settings/stake/proposal + our vote fork). */
  dao: DaoStack;
  /** The epoch period the per-epoch caps charge to, in milliseconds. */
  interval: number;
  config: DeployedConfig;
  settings: DeployedSettings;
  wallet: Wallet;
  walletScript: PlutusScript;
  walletHash: string;
  walletAddress: string;
  stakeCredential: PlutusScript;
  stakeHash: string;
  /** The treasury stake credential's reward account. */
  stakeAddress: string;
  registry: DeployedRegistry;
  /** The `treasury_bounds_effect` the wallet config is proposable by. */
  operatorEffect: PlutusScript;
  operatorEffectHash: string;
  /** The fixed delegation effect the stake credential pins. */
  delegationEffectHash: string;
  /** Every published bound script, in wallet-datum order. */
  refs: RefScript[];
  /** The wallet's spenders: each bound with its published reference script. */
  spenders: Spender[];
  /** The wallet's initial datum (all accumulators at zero). */
  initialDatum: WalletDatum;
  /** The wallet UTxO as minted (before any deposit). */
  minted: UTxO;
  /** The wallet's mint transaction: the deployment's core transaction. */
  mintTx: string;
  addresses: DeploymentAddresses;
}

/**
 * The registry's own `apply_auth`: the credential its lifecycle is authorised
 * by, and - for a **script** credential - the withdraw-0 that satisfies it.
 *
 * A **key** credential needs no authorizer: the library adds it as a required
 * signer, and the registry's launch is signed by the deployment's payer, so a
 * key authorizer has to be that payer's own key. One deployment per client can
 * therefore give each client a registry whose lifecycle is its own - gated by
 * its key rather than permissionless - while the registry stays one
 * parameterised validator.
 */
export interface RegistryAuth {
  credential: Credential;
  /** How a *script* credential is satisfied. Ignored for a key credential. */
  authorizer?: ScriptAuthorizer;
}

export interface DeployOptions {
  /**
   * The chain to deploy to. A flow cannot build one: connecting is the driver's
   * job (`scripts/lib/devnet.ts` in Node, `ui/src/lib/chain-context.ts` in the
   * browser), so every caller states it.
   */
  provider: ChainProvider;
  /** The account that pays and signs every transaction. */
  funder: Account;
  /**
   * The compiled blueprint the validators come from. Defaults to the one this
   * build carries (`../contract.js`); a driver with a fresher artifact passes it.
   */
  blueprint?: Blueprint | null;
  /**
   * Adopt a deployment of this configuration that is already on-chain instead
   * of deploying another one (see `adoptTreasury`). Off by default: the flows
   * deploy a fresh instance on purpose.
   */
  adopt?: boolean;
  /** When given, the deployment records its checks into this run. */
  checks?: Checks;
  /**
   * The operator set the `treasury_bounds_effect` is pinned to - the set a DAO
   * vote would install. Defaults to the configured set itself, so the governed
   * path exists from the first block.
   */
  effectOperators?: { members: string[]; threshold: number };
  /** The wallet config's own apply delay (defaults to the configured delay). */
  configApplyDelayMs?: number;
  /** The period the epoch caps charge to (defaults to the devnet's own epoch). */
  interval?: number;
  /** Extra spending bounds, built against the deployed wallet credential. */
  extraBounds?: (ctx: BoundContext) => Bound[];
  /**
   * Bound tags to leave out of the deployment, by their `boundsFor` tag (the
   * demo boot's presets trim here: every published bound is 50 ADA of the
   * funder's balance, parked permanently). An unknown tag fails the deployment
   * rather than quietly publishing more than the caller asked to pay for.
   */
  omitBounds?: string[];
  /**
   * Lovelace `ensureLovelace` requires the funder to hold above the reference
   * scripts (defaults to `DEPLOY_RESERVE_LOVELACE`). Held, not spent.
   */
  reserveLovelace?: bigint;
  /** The registry's initial map (defaults to empty: nothing registered yet). */
  registry?: Map<string, string>;
  /**
   * The registry's own `apply_auth` (defaults to the permissionless
   * `treasury_apply` script). It is a parameter of the registry script, so two
   * deployments that name different authorizers get different registries - see
   * `RegistryAuth`.
   */
  registryAuth?: RegistryAuth;
  /** Where the deployment's progress lines go (defaults to `console.log`). */
  log?: (message: string) => void;
}

/** A deployment failure attributed as far as the evaluator allows. */
export interface FailureReport {
  /** The script hash the evaluator named, when it named one. */
  refusedBy?: string;
  /** The first line of the error. */
  message: string;
  /** Whether the failure is a script-evaluation refusal (not a transport/build error). */
  isScriptRefusal: boolean;
}

/** Attribute a caught deployment failure to the script that refused it, if any. */
export function classifyFailure(err: unknown): FailureReport {
  const message = firstLine(err);
  const refusedBy = failingScript(err);
  return {
    refusedBy,
    message,
    isScriptRefusal: message.includes("script evaluation failed") || refusedBy !== undefined,
  };
}

/** The lovelace one UTxO carries. */
function lovelaceOf(utxo: UTxO): bigint {
  return BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
}

/** Top the funder up from the faucet when its balance is short of `needed`. */
async function ensureLovelace(
  provider: ChainProvider,
  account: Account,
  needed: bigint,
  log: (message: string) => void,
): Promise<void> {
  const utxos = await provider.fetchAddressUTxOs(account.address);
  const balance = utxos.reduce((sum, utxo) => sum + lovelaceOf(utxo), 0n);
  if (balance >= needed) return;
  const topUpAda = Math.ceil(Number(needed) / 1_000_000) + 1_000;
  log(`  funder short of ${needed} lovelace - topping up ${topUpAda} ADA from the faucet`);
  const faucet = provider.addressTopup;
  if (faucet === undefined) {
    throw new Error(
      `${account.address} holds ${balance} lovelace and the flow needs ${needed}: ` +
        "this provider has no faucet to top it up from",
    );
  }
  await faucet.call(provider, account.address, String(topUpAda));
}

/**
 * Make sure the funder can park one-shot seeds, by splitting its largest UTxO
 * into enough parts when it cannot.
 *
 * A seed is a whole UTxO, so a wallet that holds one big UTxO can deploy
 * nothing at all - and that is the shape every caller starts from: the flow
 * scripts, the DAO-creation service and the demo boot. The split is a plain
 * self-payment from the funder (`parts` outputs plus its own change, ~0.2 ADA
 * of fee), and it is idempotent: a funder that already holds enough qualifying
 * UTxOs is left alone, so a run that adopts its deployment never splits
 * anything.
 *
 * Returns the out-refs it spent. The seed choice has to skip them: a store that
 * settles behind the node still lists them as unspent, and a seed that is
 * already gone cannot be replaced.
 */
async function splitFunderForSeeds(p: {
  provider: ChainProvider;
  funder: Account;
  log: (message: string) => void;
  parts?: number;
}): Promise<{ split: boolean; spent: string[] }> {
  const parts = p.parts ?? DEPLOY_SEED_COUNT + 2;
  const free = spendableUtxos(await p.provider.fetchAddressUTxOs(p.funder.address));
  const usable = free.filter((utxo) => lovelaceOf(utxo) >= DEPLOY_SEED_MIN_LOVELACE);
  if (usable.length >= parts || free.length === 0) return { split: false, spent: [] };
  const largest = free.reduce((a, b) => (lovelaceOf(a) >= lovelaceOf(b) ? a : b));
  // Leave a fee and a change output behind: exact parts would spend the last
  // lovelace of the input on the outputs alone.
  const each = (lovelaceOf(largest) - 5_000_000n) / BigInt(parts);
  if (each < DEPLOY_SEED_MIN_LOVELACE) return { split: false, spent: [] };
  p.log(
    `  funder has ${usable.length} UTxO(s) of at least ` +
      `${Number(DEPLOY_SEED_MIN_LOVELACE) / 1e6} ADA; splitting the largest into ` +
      `${parts} of ~${Number(each) / 1e6} ADA before deploying`,
  );
  await landTx(
    p.provider,
    "the funder split",
    async () => {
      const split = newTxBuilder(p.provider);
      for (let i = 0; i < parts; i += 1) {
        split.txOut(p.funder.address, [{ unit: "lovelace", quantity: each.toString() }]);
      }
      return split.changeAddress(p.funder.address).selectUtxosFrom([largest]).complete();
    },
    [p.funder],
    p.log,
  );
  return { split: true, spent: [outRefKey(largest)] };
}

// ------------------------------------------------------------------- adoption

/**
 * How far back the funder's history is read when looking for a deployment.
 *
 * Adoption finds a deployment by hashing the candidate seeds it spent, so the
 * window has to reach back past that deployment's own transactions - and on a
 * devnet that has been used for a while that is hundreds of transactions, not
 * tens. Reading further is cheap (the history is paged, 100 hashes per request,
 * and the pages are only *hashes*), and the scan itself stops as soon as every
 * piece is found, so the real cost is the distance to the deployment rather
 * than this number.
 */
export const ADOPT_HISTORY = 1000;
/** How many transactions past the mint are scanned for the deployment's instances. */
export const ADOPT_SCAN = 40;

/** One entry whose wallet and bounds check out against the configuration. */
interface AdoptableEntry {
  entry: DirectoryEntry;
  datum: IndexDatum;
  walletScript: PlutusScript;
  walletHash: string;
  stakeCredential: PlutusScript;
  stakeHash: string;
  walletAddress: string;
  walletUtxo: UTxO;
  bounds: Bound[];
  spenders: { scriptHash: string; data: unknown }[];
}

/** The enterprise address a script hash sits at. */
function scriptAddrOf(hash: string): string {
  return serializeAddressObj(scriptAddress(hash), NETWORK_ID);
}

/** A script's own hash, the way every builder here resolves one. */
function hashOf(script: PlutusScript): string {
  return resolveScriptHash(script.code, script.version);
}

/**
 * The transaction that **launched** the instance a UTxO belongs to.
 *
 * A settings instance can be spent and recreated at its own address (a queued
 * change is exactly that), so the transaction that created the UTxO at the
 * address is not necessarily the launch. Walk back while the transaction at
 * hand spent something at the same address; the first one that did not is the
 * launch, and its inputs are where the one-shot seed is.
 */
async function launchTxOf(
  provider: ChainProvider,
  address: string,
  utxo: UTxO,
): Promise<string> {
  let tx = utxo.input.txHash;
  for (let hops = 0; hops < 16; hops += 1) {
    const spent = (await fetchTxIo(provider, tx)).inputs.find(
      (input) => input.address === address,
    );
    if (spent === undefined) return tx;
    tx = spent.txHash;
  }
  throw new RecoveryError(
    `the instance at ${address} was recreated more than 16 times; giving up on finding its launch`,
  );
}

/**
 * The one-shot seed a launch transaction spent: a script's hash is a pure
 * function of its parameters, so the input that reproduces the hash the chain
 * carries *is* the seed it was launched with.
 */
async function seedOfLaunch(
  provider: ChainProvider,
  txHash: string,
  build: (seed: TxInput) => PlutusScript,
  want: string,
): Promise<TxInput | null> {
  for (const input of (await fetchTxIo(provider, txHash)).inputs) {
    if (hashOf(build(input)) === want) return input;
  }
  return null;
}

/**
 * Walk the account's own transaction history for the one-shot seeds a
 * deployment spent.
 *
 * The seeds are parameters of the scripts a deployment launches, and the
 * deployment's own transaction history is the only place they are recorded: the
 * chain publishes the *hashes* they produce, never the seeds. `visit` sees every
 * input of every transaction walked, so a caller looking for something else (the
 * upgrade registry) finds it in the same pass.
 */
async function seedScan(p: {
  provider: ChainProvider;
  history: string[];
  scanLimit: number;
  visit: (io: TxIo, input: TxInput, position: number) => void;
  /** Stop once the transaction at `position` has been walked and this says so. */
  done: (position: number) => boolean;
}): Promise<void> {
  for (let position = 0; position < p.scanLimit; position += 1) {
    const io: TxIo = await fetchTxIo(p.provider, p.history[position]!);
    for (const input of io.inputs) p.visit(io, input, position);
    if (p.done(position)) return;
  }
}

/**
 * Read a deployment that is already on-chain, if the chain holds one that
 * matches `config` - rather than trusting a log or a hand-written env file.
 *
 * The entry's asset name is the wallet's one-shot seed transaction id and its
 * datum carries the wallet hash and the three instance policies; every script is
 * a pure function of that seed, so the whole deployment is derived and then
 * **checked against the chain**: the wallet hash against the entry, the wallet's
 * own spenders against the bounds `config` builds, the config instance's
 * members/threshold and the fee-terms instance's values against what they must
 * carry, the DAO's settings instance against the vote hash the entry names, and
 * every published bound against a reference-script UTxO at the funder's address.
 *
 * When several entries match - a long-lived devnet has many - the most recent
 * one wins, ordered by the funder's own transaction history (the only recency
 * signal the chain gives).
 *
 * Returns null when nothing matches (the caller deploys one). Throws a
 * `RecoveryError` naming the piece when something matches but a part of it is
 * missing: adopting half a deployment would mint the other half twice.
 */
export async function adoptTreasury(
  config: DaoConfig,
  options: DeployOptions,
): Promise<DeployedTreasury | null> {
  const log = options.log ?? console.log;
  const provider = options.provider;
  const interval = options.interval ?? (await devnetEpochMs(provider));
  const funder = options.funder;
  const funderCred: Credential = { kind: "key", hash: funder.keyHash };
  const omit = new Set(options.omitBounds ?? []);
  const boundsOf = (ctx: BoundContext): Bound[] =>
    [...boundsFor(config, ctx), ...(options.extraBounds?.(ctx) ?? [])].filter(
      (bound) => !omit.has(bound.tag),
    );

  // Every entry the chain publishes, in one query.
  const matches: AdoptableEntry[] = [];
  for (const entry of await entriesAtIndex(provider, options.blueprint)) {
    const datum = entry.datum;
    if (datum === null) continue;
    // The label is the wallet's seed out-reference, in text; the asset name is
    // that seed's transaction id. Both come from the entry itself.
    const [labelTx, labelIndex] = datum.id.split("#");
    if (labelTx !== entry.name || labelIndex === undefined) continue;
    const seed: TxInput = { txHash: entry.name, outputIndex: Number(labelIndex) };
    const walletScript = smartWalletScript({
      seedUtxo: seed,
      settingsPolicy: datum.config,
      settingsTokenName: SETTINGS_TOKEN_NAME,
      walletTokenName: WALLET_TOKEN_NAME,
      admin: funderCred,
    });
    const walletHash = hashOf(walletScript);
    if (walletHash !== datum.treasury) continue;
    const stakeCredential = treasuryStakeScript({
      treasuryPaymentHash: walletHash,
      walletTokenName: WALLET_TOKEN_NAME,
      proposalPolicy: datum.proposalPolicy,
      delegationEffect: hashOf(delegationEffect(datum.proposalPolicy)),
    });
    const stakeHash = hashOf(stakeCredential);
    const walletAddress = serializePlutusScript(walletScript, stakeHash, NETWORK_ID).address;
    const walletUtxo = await confirmedUtxo(
      provider,
      walletAddress,
      await provider.fetchAddressUTxOs(walletAddress),
      { log },
    );
    if (walletUtxo?.output.plutusData === undefined) continue;
    const spenders = decodeWalletSpenders(walletUtxo.output.plutusData);
    if (spenders === null) continue;
    const bounds = boundsOf({
      wallet: { kind: "script", hash: walletHash },
      walletTokenName: WALLET_TOKEN_NAME,
      treasuryPolicy: datum.settings,
      interval,
      blueprint: options.blueprint,
    });
    const want = bounds.map((bound) => hashOf(bound.script)).sort().join(",");
    const have = spenders.map((s) => s.scriptHash.toLowerCase()).sort().join(",");
    if (want !== have) continue;
    matches.push({
      entry,
      datum,
      walletScript,
      walletHash,
      stakeCredential,
      stakeHash,
      walletAddress,
      walletUtxo,
      bounds,
      spenders,
    });
  }
  if (matches.length === 0) return null;

  const history = await funderTxHashes(provider, funder.address, ADOPT_HISTORY);
  const position = new Map(history.map((hash, index) => [hash.toLowerCase(), index]));
  const mintPositionOf = (candidate: AdoptableEntry): number =>
    position.get(candidate.entry.utxo.input.txHash.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
  matches.sort((a, b) => mintPositionOf(a) - mintPositionOf(b));
  const chosen = matches[0]!;
  const mintPosition = mintPositionOf(chosen);
  log(
    `adoption: ${matches.length} deployment(s) match this configuration at ${chosen.entry.name.slice(0, 12)}...` +
      (matches.length > 1 ? " (the most recent one wins)" : ""),
  );

  // ----- the two library instances, from the addresses their policies name --
  const operatorEffect = useValidator("treasury_bounds_effect.withdraw", [
    chosen.datum.proposalPolicy,
    SETTINGS_TOKEN_NAME,
    walletConfigToData(options.effectOperators ?? {
      members: config.operators,
      threshold: config.threshold,
    }),
  ]);
  const operatorEffectHash = hashOf(operatorEffect);
  const configApplyDelayMs = options.configApplyDelayMs ?? config.applyDelaySecs * 1_000;
  const configAddr = scriptAddrOf(chosen.datum.config);
  const configUtxo = await confirmedUtxo(
    provider,
    configAddr,
    await provider.fetchAddressUTxOs(configAddr),
    { log },
  );
  const configDatum = decodeSettingsDatum(configUtxo?.output.plutusData);
  if (configUtxo === undefined || configDatum === null) {
    throw new RecoveryError(
      `the wallet-config instance (${chosen.datum.config}) the entry names is not on-chain`,
    );
  }
  const members = decodeWalletConfig(configDatum.current);
  if (
    members === null ||
    members.threshold !== config.threshold ||
    members.members.join(",") !== config.operators.join(",")
  ) {
    throw new RecoveryError(
      `the wallet-config instance at ${chosen.datum.config} carries ` +
        `${members === null ? "no WalletConfig" : `${members.members.length} members at threshold ${members.threshold}`}, ` +
        `not this configuration's ${config.operators.length} at threshold ${config.threshold}`,
    );
  }
  const configLaunch = await launchTxOf(provider, configAddr, configUtxo);
  const configSeed = await seedOfLaunch(
    provider,
    configLaunch,
    (seed) =>
      settingsScript({
        seedUtxo: seed,
        proposeAuth: scriptCred(operatorEffectHash),
        applyAuth: funderCred,
        applyDelay: configApplyDelayMs,
        settingsTokenName: SETTINGS_TOKEN_NAME,
      }),
    chosen.datum.config,
  );
  if (configSeed === null) {
    throw new RecoveryError(
      `the launch transaction ${configLaunch} of the wallet-config instance ` +
        `spends no seed that reproduces ${chosen.datum.config}`,
    );
  }

  const settingsAddr = scriptAddrOf(chosen.datum.settings);
  const settingsUtxo = await confirmedUtxo(
    provider,
    settingsAddr,
    await provider.fetchAddressUTxOs(settingsAddr),
    { log },
  );
  const settingsDatum = decodeSettingsDatum(settingsUtxo?.output.plutusData);
  if (settingsUtxo === undefined || settingsDatum === null) {
    throw new RecoveryError(
      `the fee-terms instance (${chosen.datum.settings}) the entry names is not on-chain`,
    );
  }
  const fee = decodeTreasurySettings(settingsDatum.current);
  if (
    fee === null ||
    fee.applyDelayMs !== config.applyDelaySecs * 1_000 ||
    fee.rateBps !== config.feeBps ||
    fee.beneficiary !== config.feeBeneficiary.toLowerCase()
  ) {
    throw new RecoveryError(
      `the fee-terms instance at ${chosen.datum.settings} carries ` +
        `${JSON.stringify(fee)}, not this configuration's ` +
        `${config.applyDelaySecs * 1_000} ms at ${config.feeBps} bps to ${config.feeBeneficiary}`,
    );
  }
  const treasurySettingsOf = (seed: TxInput): PlutusScript =>
    script(
      applyParamsToScript(
        validatorCode("treasury_settings.spend", options.blueprint),
        [
          outputRefToData(seed),
          credentialToData(funderCred),
          credentialToData(funderCred),
          SETTINGS_TOKEN_NAME,
        ],
        "Mesh",
      ),
    );
  const settingsLaunch = await launchTxOf(provider, settingsAddr, settingsUtxo);
  const treasurySeed = await seedOfLaunch(
    provider,
    settingsLaunch,
    treasurySettingsOf,
    chosen.datum.settings,
  );
  if (treasurySeed === null) {
    throw new RecoveryError(
      `the launch transaction ${settingsLaunch} of the fee-terms instance ` +
        `spends no seed that reproduces ${chosen.datum.settings}`,
    );
  }
  const treasurySettings = treasurySettingsOf(treasurySeed);

  // ----- the DAO settings instance and the registry, by their own seeds -----
  // The registry's parameters are how a candidate seed is recognised, so the
  // authorizer it was deployed with has to be the one this deployment uses.
  const applyScript = useValidator("treasury_apply.withdraw", [SETTINGS_TOKEN_NAME]);
  const applyAuth: Credential = options.registryAuth?.credential ?? {
    kind: "script",
    hash: hashOf(applyScript),
  };
  const applyDelayMs = config.applyDelaySecs * 1_000;
  const registryParams = (seed: TxInput): unknown[] => [
    outputRefToData(seed),
    credentialToData(funderCred),
    credentialToData(applyAuth),
    applyDelayMs,
    SETTINGS_TOKEN_NAME,
  ];
  let daoSettingsSeed: TxInput | null = null;
  const registryHits: { seed: TxInput; address: string; position: number }[] = [];
  const scanLimit =
    mintPosition === Number.MAX_SAFE_INTEGER
      ? ADOPT_SCAN
      : Math.min(history.length, mintPosition + ADOPT_SCAN);
  await seedScan({
    provider,
    history,
    scanLimit,
    visit: (io, input, position) => {
      if (daoSettingsSeed === null) {
        // The DAO settings instance's own hash is a parameter of the vote
        // script, so the seed that reproduces the entry's `vote` field is the
        // one this deployment launched.
        if (hashOf(daoStackParts(input, funderCred).vote) === chosen.datum.vote) {
          daoSettingsSeed = input;
        }
      }
      const address = serializePlutusScript(
        useValidator("treasury_registry_settings.spend", registryParams(input)),
        undefined,
        NETWORK_ID,
      ).address;
      if (io.outputs.some((output) => output.address === address)) {
        registryHits.push({ seed: input, address, position });
      }
    },
    done: (position) =>
      daoSettingsSeed !== null && registryHits.length > 0 && position > mintPosition,
  });
  if (daoSettingsSeed === null) {
    throw new RecoveryError(
      `the DAO settings instance behind ${chosen.datum.proposalPolicy} was not found ` +
        `among the funder's last ${scanLimit} transactions`,
    );
  }
  const daoSettingsAddr = scriptAddrOf(hashOf(daoStackParts(daoSettingsSeed, funderCred).settings));
  const daoSettingsUtxo = await confirmedUtxo(
    provider,
    daoSettingsAddr,
    await provider.fetchAddressUTxOs(daoSettingsAddr),
    { log },
  );
  if (daoSettingsUtxo?.output.plutusData === undefined) {
    throw new RecoveryError(`the DAO settings instance at ${daoSettingsAddr} is not on-chain`);
  }
  // The phases are the deployment's, not this process's: a round that ran on
  // the local default against a settings instance launched with others would be
  // refused by the proposal validator, which compares the datum's
  // `timing_config` against the settings it reads.
  const daoTimings = daoTimingsOf(daoSettingsUtxo.output.plutusData);
  if (daoTimings === null) {
    throw new RecoveryError(
      `the DAO settings instance at ${daoSettingsAddr} carries no phase lengths`,
    );
  }
  const dao = daoStackFrom({
    seedUtxo: daoSettingsSeed,
    admin: funderCred,
    settingsUtxo: daoSettingsUtxo,
    timings: daoTimings,
  });
  if (registryHits.length === 0) {
    throw new RecoveryError(
      `the upgrade registry launched with ${chosen.entry.name.slice(0, 12)}... was not found ` +
        `among the funder's last ${scanLimit} transactions`,
    );
  }
  // The registry is launched after the mint and before the next deployment's
  // first transaction, so among the candidates newer than the mint it is the
  // *oldest* one - the next deployment's registry is newer than it.
  const beforeMint = registryHits.filter((hit) => hit.position < mintPosition);
  const registryPick = (beforeMint.length > 0 ? beforeMint : registryHits).sort(
    (a, b) => b.position - a.position,
  )[0]!;
  const registryUtxo = await confirmedUtxo(
    provider,
    registryPick.address,
    await provider.fetchAddressUTxOs(registryPick.address),
    { log },
  );
  if (registryUtxo?.output.plutusData === undefined) {
    throw new RecoveryError(`the upgrade registry at ${registryPick.address} is not on-chain`);
  }
  const registryScript = useValidator(
    "treasury_registry_settings.spend",
    registryParams(registryPick.seed),
  );
  const registryMintScript = useValidator(
    "treasury_registry_settings.mint",
    registryParams(registryPick.seed),
  );

  // ----- every published bound, by the hash the wallet's datum carries ------
  const funderUtxos = await provider.fetchAddressUTxOs(funder.address);
  const refs: RefScript[] = [];
  for (const bound of chosen.bounds) {
    const hash = hashOf(bound.script);
    const published = await confirmedUtxo(
      provider,
      funder.address,
      funderUtxos.filter(
        (u) =>
          u.output.scriptRef !== undefined &&
          u.output.scriptHash?.toLowerCase() === hash.toLowerCase(),
      ),
      { log },
    );
    if (published === undefined) {
      throw new RecoveryError(
        `the reference script for "${bound.tag}" (${hash}) is not published at ${funder.address}`,
      );
    }
    refs.push({ script: bound.script, hash, utxo: published });
  }
  const spenders: Spender[] = chosen.bounds.map((bound, i) => ({ ...bound, ref: refs[i]! }));

  // The wallet's own accumulators, read back from the datum it carries.
  const state = walletStateOf(spenders, chosen.spenders, config.assets);

  const walletRefUtxo = await confirmedUtxo(
    provider,
    funder.address,
    funderUtxos.filter(
      (u) =>
        u.output.scriptRef !== undefined &&
        u.output.scriptHash?.toLowerCase() === chosen.walletHash.toLowerCase(),
    ),
    { log },
  );
  if (walletRefUtxo === undefined) {
    throw new RecoveryError(
      `the wallet's own script (${chosen.walletHash}) is not published at ${funder.address}`,
    );
  }
  const wallet: Wallet = {
    ref: { script: chosen.walletScript, hash: chosen.walletHash, utxo: walletRefUtxo },
    address: chosen.walletAddress,
    spenders,
    utxo: chosen.walletUtxo,
    state,
  };

  const indexScript = useValidator("treasury_index.treasury_index.mint", []);
  const configScript = settingsScript({
    seedUtxo: configSeed,
    proposeAuth: scriptCred(operatorEffectHash),
    applyAuth: funderCred,
    applyDelay: configApplyDelayMs,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const stakeAddress = rewardAddressOf(chosen.stakeHash);
  const delegationEffectHash = hashOf(delegationEffect(chosen.datum.proposalPolicy));
  return {
    adopted: true,
    txIds: [],
    provider,
    funder,
    dao,
    interval,
    config: {
      script: configScript,
      policy: chosen.datum.config,
      address: scriptAddrOf(chosen.datum.config),
      utxo: configUtxo,
      datum: {
        // The builder's schema, not the decoder's. An adopted deployment hands
        // this `current` to `applyParts`, which re-encodes it into the
        // continuation - and a JSON-schema node makes the builder read
        // `alternative` off it and throw on `BigInt(undefined)`.
        current: toMeshData(configDatum.current),
        next: configDatum.next === null ? null : toMeshData(configDatum.next),
        nextApply: configDatum.nextApply,
      },
      applyDelayMs: configApplyDelayMs,
    },
    settings: {
      script: treasurySettings,
      policy: chosen.datum.settings,
      address: scriptAddrOf(chosen.datum.settings),
      utxo: settingsUtxo,
      applyDelayMs,
    },
    wallet,
    walletScript: chosen.walletScript,
    walletHash: chosen.walletHash,
    walletAddress: chosen.walletAddress,
    stakeCredential: chosen.stakeCredential,
    stakeHash: chosen.stakeHash,
    stakeAddress,
    registry: {
      script: registryScript,
      mintScript: registryMintScript,
      policy: hashOf(registryScript),
      address: registryPick.address,
      utxo: registryUtxo,
      modules: registryFromUtxo(registryUtxo),
    },
    operatorEffect,
    operatorEffectHash,
    delegationEffectHash,
    refs,
    spenders,
    initialDatum: walletDatumFor(spenders, 0, { ada: 0n, assets: {} }),
    minted: chosen.walletUtxo,
    mintTx: chosen.entry.utxo.input.txHash,
    addresses: {
      settings: scriptAddrOf(chosen.datum.settings),
      wallet: chosen.walletAddress,
      stakeCredential: stakeAddress,
      proposal: dao.proposalAddr,
      vote: dao.voteAddr,
      registry: registryPick.address,
      index: serializePlutusScript(indexScript, undefined, NETWORK_ID).address,
    },
  };
}

/**
 * A treasury read off the chain by its own address: the pieces a flow needs to
 * act on one it did not deploy in this run.
 *
 * A treasury is named by its address alone - that is all the chain shows a
 * client, and all a page can render - so everything here is recovered from the
 * address plus the entry that indexes it.
 */
export interface TreasuryRef {
  /** The wallet's own base address (payment = the wallet script). */
  address: string;
  walletScript: PlutusScript;
  walletHash: string;
  walletUtxo: UTxO;
  /** The wallet's stake credential, and the reward account it addresses. */
  stakeCredential: PlutusScript;
  stakeHash: string;
  stakeAddress: string;
  /** The delegation effect's withdraw-0: a delegation poll's fixed option 0. */
  delegationEffectHash: string;
  /** The epoch period the wallet's caps charge to, in milliseconds. */
  interval: number;
  /** The DAO the treasury answers to. */
  dao: DaoStack;
  /** The fee-terms instance a closed poll writes. */
  settings: {
    script: PlutusScript;
    policy: string;
    address: string;
    utxo: UTxO;
    applyDelayMs: number;
  };
  /** The fee terms that instance holds. */
  terms: { applyDelayMs: number; beneficiary: string; rateBps: number };
}

/**
 * Read the treasury at `address` off the chain.
 *
 * Everything is derived from the address and the index entry that names its
 * wallet hash, except one thing: the DAO settings instance was launched with a
 * one-shot seed, and a seed is only recorded in the history of the account that
 * spent it. **The caller's account must therefore be the one that deployed this
 * treasury** - `deployTreasury` and the flows below it all take the payer as the
 * deployment's own funder, and this throws a `RecoveryError` naming that when the
 * history does not hold the seed.
 */
export async function treasuryAt(
  address: string,
  options: DeployOptions,
): Promise<TreasuryRef> {
  const log = options.log ?? console.log;
  const provider = options.provider;
  const funder = options.funder;
  const blueprint = options.blueprint ?? bundledBlueprint;
  const admin: Credential = { kind: "key", hash: funder.keyHash };
  const { scriptHash: walletHash } = deserializeAddress(address);

  const entry = (await entriesAtIndex(provider, blueprint)).find(
    (candidate) => candidate.datum?.treasury.toLowerCase() === walletHash.toLowerCase(),
  );
  const datum = entry?.datum;
  if (datum === undefined || datum === null) {
    throw new RecoveryError(
      `no treasury entry on this chain names the wallet ${walletHash} (${address})`,
    );
  }
  const [seedTxHash = "", seedIndex = ""] = datum.id.split("#");
  const seed: TxInput = { txHash: seedTxHash, outputIndex: Number(seedIndex) };
  if (!/^[0-9a-fA-F]{64}$/.test(seed.txHash) || !Number.isInteger(seed.outputIndex)) {
    throw new RecoveryError(
      `the entry for ${walletHash} carries no wallet seed: its id is ${datum.id}`,
    );
  }
  const walletScript = smartWalletScript({
    seedUtxo: seed,
    settingsPolicy: datum.config,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: WALLET_TOKEN_NAME,
    admin,
  });
  if (hashOf(walletScript) !== walletHash) {
    throw new RecoveryError(
      `the entry for ${walletHash} rebuilds a different wallet script ` +
        `(${hashOf(walletScript)}): its seed ${datum.id} and the caller's key ` +
        `${funder.keyHash} are not the ones it was deployed with`,
    );
  }
  const walletUtxo = await confirmedUtxo(
    provider,
    address,
    await provider.fetchAddressUTxOs(address),
    { log },
  );
  if (walletUtxo?.output.plutusData === undefined) {
    throw new RecoveryError(`the treasury wallet at ${address} is not on-chain`);
  }
  const delegationEffectHash = hashOf(delegationEffect(datum.proposalPolicy));
  const stakeCredential = treasuryStakeScript({
    treasuryPaymentHash: walletHash,
    walletTokenName: WALLET_TOKEN_NAME,
    proposalPolicy: datum.proposalPolicy,
    delegationEffect: delegationEffectHash,
  });
  const stakeHash = hashOf(stakeCredential);
  const interval = options.interval ?? (await devnetEpochMs(provider));

  // ----- the fee-terms instance the entry names ----------------------------
  const settingsAddr = scriptAddrOf(datum.settings);
  const settingsUtxo = await confirmedUtxo(
    provider,
    settingsAddr,
    await provider.fetchAddressUTxOs(settingsAddr),
    { log },
  );
  const settingsDatum = decodeSettingsDatum(settingsUtxo?.output.plutusData);
  if (settingsUtxo === undefined || settingsDatum === null) {
    throw new RecoveryError(`the fee-terms instance at ${settingsAddr} is not on-chain`);
  }
  const terms = decodeTreasurySettings(settingsDatum.current);
  if (terms === null) {
    throw new RecoveryError(`the fee-terms instance at ${settingsAddr} carries no terms`);
  }
  const treasurySettingsOf = (settingsSeed: TxInput): PlutusScript =>
    script(
      applyParamsToScript(
        validatorCode("treasury_settings.spend", blueprint),
        [
          outputRefToData(settingsSeed),
          credentialToData(admin),
          credentialToData(admin),
          SETTINGS_TOKEN_NAME,
        ],
        "Mesh",
      ),
    );
  const settingsLaunch = await launchTxOf(provider, settingsAddr, settingsUtxo);
  const settingsSeed = await seedOfLaunch(
    provider,
    settingsLaunch,
    treasurySettingsOf,
    datum.settings,
  );
  if (settingsSeed === null) {
    throw new RecoveryError(
      `the launch transaction ${settingsLaunch} of the fee-terms instance ` +
        `spends no seed that reproduces ${datum.settings}`,
    );
  }

  // ----- the DAO settings instance, by the seed its vote hash pins --------
  const history = await funderTxHashes(provider, funder.address, ADOPT_HISTORY);
  let daoSettingsSeed: TxInput | null = null;
  await seedScan({
    provider,
    history,
    scanLimit: history.length,
    visit: (_io, input) => {
      if (daoSettingsSeed !== null) return;
      if (hashOf(daoStackParts(input, admin, undefined, blueprint).vote) === datum.vote) {
        daoSettingsSeed = input;
      }
    },
    done: () => daoSettingsSeed !== null,
  });
  if (daoSettingsSeed === null) {
    throw new RecoveryError(
      `the DAO settings instance behind ${datum.proposalPolicy} was not found among ` +
        `${funder.address}'s last ${history.length} transactions: the one-shot seed that ` +
        "launched it is recorded only there, so a treasury can be acted on by the account " +
        "that deployed it",
    );
  }
  const daoSettingsAddr = scriptAddrOf(
    hashOf(daoStackParts(daoSettingsSeed, admin, undefined, blueprint).settings),
  );
  const daoSettingsUtxo = await confirmedUtxo(
    provider,
    daoSettingsAddr,
    await provider.fetchAddressUTxOs(daoSettingsAddr),
    { log },
  );
  if (daoSettingsUtxo?.output.plutusData === undefined) {
    throw new RecoveryError(`the DAO settings instance at ${daoSettingsAddr} is not on-chain`);
  }
  const daoTimings = daoTimingsOf(daoSettingsUtxo.output.plutusData);
  if (daoTimings === null) {
    throw new RecoveryError(
      `the DAO settings instance at ${daoSettingsAddr} carries no phase lengths`,
    );
  }
  return {
    address,
    walletScript,
    walletHash,
    walletUtxo,
    stakeCredential,
    stakeHash,
    stakeAddress: rewardAddressOf(stakeHash),
    delegationEffectHash,
    interval,
    dao: daoStackFrom({
      seedUtxo: daoSettingsSeed,
      admin,
      settingsUtxo: daoSettingsUtxo,
      timings: daoTimings,
      blueprint,
    }),
    settings: {
      script: treasurySettingsOf(settingsSeed),
      policy: datum.settings,
      address: settingsAddr,
      utxo: settingsUtxo,
      applyDelayMs: terms.applyDelayMs,
    },
    terms,
  };
}

/**
 * Deploy the whole stack for `config`, and return the real addresses plus
 * everything a flow needs to keep working with it.
 *
 * Not idempotent, not instant: callers that may run concurrently must serialize
 * (the service does). With `options.adopt` it first tries to adopt a deployment
 * of the same configuration that is already on-chain, and only deploys when the
 * chain has none.
 */
export async function deployTreasury(
  config: DaoConfig,
  options: DeployOptions,
): Promise<DeployedTreasury> {
  const log = options.log ?? console.log;
  const checks = options.checks;
  const scenario = (title: string): void => checks?.scenario(title);
  const provider = options.provider;
  const interval = options.interval ?? (await devnetEpochMs(provider));
  const funder = options.funder;
  if (options.adopt === true) {
    const adopted = await adoptTreasury(config, { ...options, provider, interval, funder });
    if (adopted !== null) return adopted;
    log("no deployment of this configuration is on-chain; deploying one");
  }

  /**
   * The out-refs this deployment **holds out** of every input set: its one-shot
   * seeds (`held` - each is a parameter of the script it launches, so a rebuild
   * cannot replace one), and every reference script it has published or reused
   * (`published` - a UTxO at the funder's address worth 50 ADA and carrying a
   * `scriptRef`, which nothing may spend and which the ledger also refuses as an
   * input of the transaction that names it).
   */
  const held = new Set<string>();
  const published = new Set<string>();
  /** What the funder may still spend: the chain's spendable set, minus both. */
  const reservable = async (): Promise<UTxO[]> =>
    spendableUtxos(await provider.fetchAddressUTxOs(funder.address)).filter(
      (utxo) => !held.has(outRefKey(utxo)) && !published.has(outRefKey(utxo)),
    );

  // A seed is a whole UTxO, so the funder has to hold enough of them before the
  // first instance transaction: split for them when it does not. The split is
  // the only thing built before them, and its own inputs are skipped below.
  const setup = await splitFunderForSeeds({ provider, funder, log });
  const spentOnSetup = new Set(setup.spent);

  /**
   * Every seed this deployment parks, chosen **now**: from one chain read, taken
   * before a single instance transaction of it is built.
   *
   * A seed is a parameter of the script it launches, so it can never be swapped
   * for another one - whatever spends it, that is the end of the deployment.
   * Choosing one between two transactions is only safe while the read it comes
   * from is current, and on preprod the store behind `fetchAddressUTxOs` settles
   * behind the node, so it can offer a UTxO this deployment's own previous
   * transaction spent moments earlier. That is how a resume picked a fee-terms
   * seed the wallet-config launch had just spent (and an earlier one a wallet
   * seed the fee-terms launch had spent): four silent rebuilds, and an instance
   * nothing can use.
   *
   * A read taken before anything is built cannot see this deployment's own
   * spends at all, so it cannot offer one. Each seed is held from the moment it
   * is chosen, so no transaction built later can spend it either, however far
   * behind the store is.
   */
  const free = spendableUtxos(await provider.fetchAddressUTxOs(funder.address)).filter(
    (utxo) =>
      !spentOnSetup.has(outRefKey(utxo)) &&
      lovelaceOf(utxo) >= DEPLOY_SEED_MIN_LOVELACE,
  );
  if (free.length < DEPLOY_SEED_COUNT) {
    throw new Error(
      `a deployment parks ${DEPLOY_SEED_COUNT} UTxOs as one-shot seeds (wallet, DAO ` +
        `settings, wallet config, fee terms, upgrade registry), each of at least ` +
        `${Number(DEPLOY_SEED_MIN_LOVELACE) / 1e6} ADA, and ${funder.address} holds ` +
        `${free.length} that qualify - reference scripts parked at that address are ` +
        `not spendable, so fund the wallet and retry`,
    );
  }
  const seed = free[0]!;
  const daoSettingsSeed = free[1]!;
  const configSeed = free[2]!;
  const treasurySeed = free[3]!;
  const registrySeed = free[4]!;
  const walletSeedRef = outRefKey(seed);
  for (const parked of [seed, daoSettingsSeed, configSeed, treasurySeed, registrySeed]) {
    held.add(outRefKey(parked));
  }
  log(
    `  one-shot seeds, chosen from one chain read before anything is built and ` +
      `held out of every transaction from here on: wallet ${walletSeedRef} (the ` +
      `deployment's id), DAO settings ${outRefKey(daoSettingsSeed)}, wallet config ` +
      `${outRefKey(configSeed)}, fee terms ${outRefKey(treasurySeed)}, upgrade ` +
      `registry ${outRefKey(registrySeed)}`,
  );

  /**
   * What the mint may spend: everything but the reference scripts it names, and
   * everything but the seeds this deployment has not spent yet - its own wallet
   * seed excepted, because the mint is what spends it.
   */
  const mintSpendable = async (): Promise<UTxO[]> =>
    spendableUtxos(await provider.fetchAddressUTxOs(funder.address)).filter(
      (utxo) =>
        !published.has(outRefKey(utxo)) &&
        (outRefKey(utxo) === walletSeedRef || !held.has(outRefKey(utxo))),
    );

  /**
   * The reserving view, plus the one seed the transaction being built is
   * allowed to spend: its own launch takes that seed as an input, and the
   * selector may pay the fee out of it too (the value returns as change).
   */
  const reservableWith = (parked: UTxO) => async (): Promise<UTxO[]> => [
    ...(await reservable()),
    parked,
  ];

  /**
   * Refuse to build against a seed the chain no longer holds. The rebuild loop
   * retries a transaction whose inputs raced, but a spent seed is not a race:
   * it is a parameter of the script, so every rebuild fails identically and the
   * ledger reports only an out-reference inside `BadInputsUTxO`. Naming the
   * seed, and what it parameterizes, is what turns four silent attempts into
   * one answer.
   */
  const requireSeed = async (seed: UTxO, what: string): Promise<void> => {
    const live = await provider.fetchAddressUTxOs(funder.address);
    if (!live.some((utxo) => outRefKey(utxo) === outRefKey(seed))) {
      throw new Error(
        `the ${what} seed ${outRefKey(seed)} is already spent, and the instance ` +
          `scripts are parameterized by it: this deployment cannot continue - it ` +
          `has to be deployed from a seed the chain still holds`,
      );
    }
  };

  /** Every transaction this run submits, in the order it landed. */
  const txIds: string[] = [];

  /**
   * Build, sign, submit and wait; the ledger must accept it. `utxos` is called
   * again on every attempt, so a rebuild picks from a freshly read set; `seed`
   * names a one-shot seed the build must not go ahead without.
   */
  const accepted = async (
    label: string,
    payer: Account,
    parts: PartsOrNow,
    utxos?: () => Promise<UTxO[]>,
    seed?: { utxo: UTxO; what: string },
  ): Promise<string> => {
    let hash: string;
    try {
      hash = await landTx(
        provider,
        label,
        async (nowMs) => {
          if (seed !== undefined) await requireSeed(seed.utxo, seed.what);
          return buildWith(
            provider,
            payer,
            await partsAt(parts, nowMs),
            utxos === undefined ? await reservable() : await utxos(),
            nowMs,
          );
        },
        [payer],
        log,
      );
    } catch (err) {
      checks?.fail(label, `expected ACCEPTED, got: ${firstLine(err)}`);
      throw err;
    }
    checks?.pass(label, `accepted (${hash.slice(0, 16)}...)`);
    txIds.push(hash);
    return hash;
  };

  const funderCred: Credential = { kind: "key", hash: funder.keyHash };

  // ----- the DAO the treasury answers to -----------------------------------
  scenario("the DAO the treasury answers to");
  const dao = await launchDao({
    provider,
    payer: funder,
    accepted,
    utxos: reservableWith(daoSettingsSeed),
    seed: daoSettingsSeed,
    blueprint: options.blueprint,
    // The phases are part of the deployed configuration (they are hashed into
    // the settings instance's datum), so a deployment that named them - or the
    // `DEMO_PROPOSAL_PHASES_MS` override - decides the round's timeline here.
    ...(config.phases === undefined
      ? {}
      : {
          timings: {
            draftLength: config.phases.draft,
            votingLength: config.phases.voting,
            tallyLength: config.phases.tally,
          },
        }),
  });
  const delegation = delegationEffect(dao.proposalPolicy);
  const delegationEffectHash = resolveScriptHash(delegation.code, delegation.version);
  const delegationRegistered = await registerScriptCredential(
    provider,
    funder,
    delegationEffectHash,
    reservable,
  );
  log(
    `  DAO settings at ${dao.settingsAddr}; delegation effect ` +
      `${delegationEffectHash} (withdraw account registered: ${delegationRegistered})`,
  );

  // ----- the wallet config, and the operator set a vote installs -----------
  scenario("the wallet config, and the operator set a vote installs");
  const effectOperators = options.effectOperators ?? {
    members: config.operators,
    threshold: config.threshold,
  };
  const operatorEffect = useValidator("treasury_bounds_effect.withdraw", [
    dao.proposalPolicy,
    SETTINGS_TOKEN_NAME,
    walletConfigToData(effectOperators),
  ]);
  const operatorEffectHash = resolveScriptHash(operatorEffect.code, operatorEffect.version);
  const operatorRegistered = await registerScriptCredential(
    provider,
    funder,
    operatorEffectHash,
    reservable,
  );

  const configApplyDelayMs = options.configApplyDelayMs ?? config.applyDelaySecs * 1_000;
  const configScript = settingsScript({
    seedUtxo: configSeed.input,
    proposeAuth: scriptCred(operatorEffectHash),
    applyAuth: funderCred,
    applyDelay: configApplyDelayMs,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const configAddr = settingsScriptAddress(configScript, NETWORK_ID);
  const configPolicy = resolveScriptHash(configScript.code, configScript.version);
  const configDatum: SettingsDatum = {
    current: walletConfigToData({
      members: config.operators,
      threshold: config.threshold,
    }),
    next: null,
    nextApply: null,
  };
  const configHash = await accepted(
    `launch the wallet's M-of-N config (${config.operators.length} members, threshold ${config.threshold}), ` +
      `proposable only by ${operatorEffectHash.slice(0, 12)}... ` +
      `(its withdraw account registered: ${operatorRegistered})`,
    funder,
    launchParts({
      script: configScript,
      seedUtxo: configSeed,
      datum: configDatum,
      applyAuth: funderCred,
      minUtxoLovelace: CONFIG_MIN_LOVELACE,
      networkId: NETWORK_ID,
    }),
    reservableWith(configSeed),
    { utxo: configSeed, what: "wallet config" },
  );
  const configUtxo = await scriptOutputOf(provider, configHash, configAddr);
  log(`  wallet config (M-of-N, governed) at ${configAddr}`);

  // ----- our TreasurySettings instance (the fee terms) ---------------------
  scenario("our TreasurySettings instance - the fee terms");
  const applyDelayMs = config.applyDelaySecs * 1_000;
  const treasurySettings = script(
    applyParamsToScript(
      validatorCode("treasury_settings.spend"),
      [
        outputRefToData(treasurySeed.input),
        credentialToData(funderCred),
        credentialToData(funderCred),
        SETTINGS_TOKEN_NAME,
      ],
      "Mesh",
    ),
  );
  const treasuryAddr = settingsScriptAddress(treasurySettings, NETWORK_ID);
  const treasuryPolicy = resolveScriptHash(treasurySettings.code, treasurySettings.version);
  // Logged before the transaction is built: the settings instance's own datum
  // check is what refuses an out-of-range `applyDelaySecs` (or fee rate), and
  // its script hash is what a refusal is attributed to.
  log(`  TreasurySettings (fee terms) at ${treasuryAddr}`);
  const treasuryHash = await landTx(
    provider,
    "launch the TreasurySettings instance (the fee terms)",
    async () => {
      await requireSeed(treasurySeed, "fee terms");
      return buildWith(
        provider,
        funder,
        launchParts({
          script: treasurySettings,
          seedUtxo: treasurySeed,
          datum: {
            current: treasurySettingsData(
              applyDelayMs,
              { kind: "key", hash: config.feeBeneficiary },
              config.feeBps,
            ),
            next: null,
            nextApply: null,
          },
          applyAuth: funderCred,
          // Clear of the `Propose` continuation's min-UTxO, or a fee-terms
          // change could never be queued (see `SETTINGS_MIN_LOVELACE`).
          minUtxoLovelace: SETTINGS_MIN_LOVELACE,
          networkId: NETWORK_ID,
        }),
        await reservableWith(treasurySeed)(),
      );
    },
    [funder],
    log,
  );
  txIds.push(treasuryHash);
  const treasuryUtxo = await scriptOutputOf(provider, treasuryHash, treasuryAddr);

  // ----- the wallet, its stake credential, and the bounds it must carry ----
  scenario("the one wallet, and the bounds it must carry");
  const walletScript = smartWalletScript({
    seedUtxo: seed.input,
    settingsPolicy: configPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: WALLET_TOKEN_NAME,
    admin: funderCred,
  });
  const walletHash = resolveScriptHash(walletScript.code, walletScript.version);
  const walletCred: Credential = { kind: "script", hash: walletHash };
  const stakeCredential = treasuryStakeScript({
    treasuryPaymentHash: walletHash,
    walletTokenName: WALLET_TOKEN_NAME,
    proposalPolicy: dao.proposalPolicy,
    delegationEffect: delegationEffectHash,
  });
  const stakeHash = resolveScriptHash(stakeCredential.code, stakeCredential.version);
  const walletAddress = serializePlutusScript(walletScript, stakeHash, NETWORK_ID).address;

  const boundContext: BoundContext = {
    wallet: walletCred,
    walletTokenName: WALLET_TOKEN_NAME,
    treasuryPolicy,
    interval,
    blueprint: options.blueprint,
  };
  const built = [
    ...boundsFor(config, boundContext),
    ...(options.extraBounds?.(boundContext) ?? []),
  ];
  // A caller may leave bounds out; an unknown tag is a typo worth failing on,
  // not a silent 50 ADA per bound the caller did not ask to park.
  const omit = new Set(options.omitBounds ?? []);
  const unknown = [...omit].filter((tag) => !built.some((bound) => bound.tag === tag));
  if (unknown.length > 0) {
    throw new Error(
      `omitBounds names no such bound: ${unknown.join(", ")}; this configuration ` +
        `builds ${built.map((bound) => bound.tag).join(", ")}`,
    );
  }
  const bounds = built.filter((bound) => !omit.has(bound.tag));

  // ----- publish every bound as a reference script, in one transaction -----
  scenario("publish every bound as a reference script, in one transaction");
  // A bound's script hash is a pure function of the deployment's parameters, and
  // a reference script is just a UTxO at the funder's address carrying it. A
  // deployment that failed *after* publishing - a stuck mint, a lost
  // transaction - leaves those UTxOs behind, so reuse them by hash instead of
  // parking a second 50-ADA copy of each beside the first.
  const reportedByHash = new Map<string, UTxO[]>();
  for (const utxo of await provider.fetchAddressUTxOs(funder.address)) {
    const hash = utxo.output.scriptHash?.toLowerCase();
    if (hash === undefined || utxo.output.scriptRef === undefined) continue;
    reportedByHash.set(hash, [...(reportedByHash.get(hash) ?? []), utxo]);
  }
  const publishedByHash = new Map<string, UTxO>();
  for (const [hash, candidates] of reportedByHash) {
    // Confirm each through the transaction route first: the address route can
    // report a UTxO the chain has never had, and a reference witness naming one
    // fails the transaction that spends it. A hash whose every reported copy is
    // a phantom counts as not published, and the script is published fresh.
    const utxo = await confirmedUtxo(provider, funder.address, candidates, { log }).catch(
      (err) => {
        if (err instanceof PhantomUtxo) return undefined;
        throw err;
      },
    );
    if (utxo !== undefined) publishedByHash.set(hash, utxo);
  }
  const reusedByHash = new Map<string, RefScript>();
  const toPublish: typeof bounds = [];
  for (const bound of bounds) {
    const hash = hashOf(bound.script).toLowerCase();
    const utxo = publishedByHash.get(hash);
    if (utxo === undefined) toPublish.push(bound);
    else reusedByHash.set(hash, { script: bound.script, hash, utxo });
  }
  if (reusedByHash.size > 0) {
    log(`  reusing ${reusedByHash.size} reference script(s) already at ${funder.address}`);
  }
  await ensureLovelace(
    provider,
    funder,
    BigInt(toPublish.length + 1) * BigInt(REF_SCRIPT_COIN) +
      (options.reserveLovelace ?? DEPLOY_RESERVE_LOVELACE),
    log,
  );
  if (toPublish.length > 0) {
    log(`\nPublishing ${toPublish.length} reference scripts ...`);
  }
  const fresh =
    toPublish.length === 0
      ? []
      : await publishRefScripts(provider, funder, toPublish, [...held], log);
  const freshByHash = new Map(fresh.map((ref) => [ref.hash.toLowerCase(), ref]));
  const refs: RefScript[] = bounds.map(
    (bound) =>
      reusedByHash.get(hashOf(bound.script).toLowerCase()) ??
      freshByHash.get(hashOf(bound.script).toLowerCase())!,
  );
  const spenders: Spender[] = bounds.map((b, i) => ({ ...b, ref: refs[i] }));

  // ----- mint the wallet, registering every bound by reference -------------
  scenario("mint the wallet, registering every bound by reference");
  log(`\nMinting the wallet with ${spenders.length} bounds ...`);
  const initialDatum = walletDatumFor(spenders, 0, { ada: 0n, assets: {} });

  // The directory entry: what lets a client with no off-chain service find this
  // DAO at all. Its datum carries the hashes a client cannot derive - every one
  // of them is a function of the seed - plus the policy that enumerates the
  // DAO's proposals. `treasury: walletHash` is the field the policy *checks*:
  // this transaction must mint the treasury NFT under exactly it.
  const indexScript = useValidator("treasury_index.treasury_index.mint", []);
  const indexAddr = serializePlutusScript(indexScript, undefined, NETWORK_ID).address;
  const indexDatum = mConStr0([
    // The label is the seed out-reference, in text: unique, deterministic, and
    // known before the transaction is built (the seed's own transaction id is
    // the entry's asset name, so name and label agree). Mesh encodes a string
    // as UTF-8, so no hex-encoding here.
    `${seed.input.txHash}#${seed.input.outputIndex}`,
    walletHash,
    dao.proposalPolicy,
    resolveScriptHash(dao.vote.code, dao.vote.version),
    // The fee-terms instance - the `treasury_settings` UTxO carrying
    // `TreasurySettings { apply_delay, fee }`. NOT the library DAO settings
    // instance launched above (`DaoStack.settings`, whose `current` is
    // `DaoSettings`): a client reads the entry's `settings` field to show the
    // fee terms and the change queued behind the timelock, which only this
    // instance carries. It is also the address under `addresses.settings`.
    treasuryPolicy,
    // The wallet-config instance: where the operators are. A client cannot
    // work it out, so the entry names it (see `treasury/index`).
    configPolicy,
  ]);

  const mintParts = walletMintPartsWithReferences({
    script: walletScript,
    walletTokenName: WALLET_TOKEN_NAME,
    seedUtxo: seed,
    datum: initialDatum,
    admin: funderCred,
    spenders: spenders.map((s) => s.ref),
    refAddress: funder.address,
    walletAddress,
    index: { script: indexScript, address: indexAddr, datum: indexDatum },
  });
  // Every script this deployment publishes is part of what it ships, so no
  // later transaction of the same deployment may spend one. (The ledger also
  // forbids a reference input being spent in the same transaction - which is
  // what the mint would do if its fee selector reached for one of these
  // 50-ADA outputs at the funder's address.)
  for (const ref of spenders) published.add(outRefKey(ref.ref.utxo));
  let mintBytes = 0;
  const mintHash = await landTx(
    provider,
    "mint the wallet NFT with every bound registered by reference",
    async () => {
      await requireSeed(seed, "wallet");
      const tx = await buildWith(provider, funder, mintParts, await mintSpendable());
      mintBytes = tx.length / 2;
      return tx;
    },
    [funder],
    log,
  );
  txIds.push(mintHash);
  const minted = await scriptOutputOf(provider, mintHash, walletAddress);
  log(`  mint ${mintBytes} bytes - wallet NFT at ${walletAddress}`);

  const walletRefUtxo = (await provider.fetchUTxOs(mintHash)).find(
    (u) => u.output.scriptHash?.toLowerCase() === walletHash,
  );
  if (!walletRefUtxo) throw new Error(`no published wallet script in ${mintHash}`);
  published.add(outRefKey(walletRefUtxo));
  log(
    `  wallet script published - ${(walletRefUtxo.output.scriptRef?.length ?? 0) / 2} bytes`,
  );

  const wallet: Wallet = {
    ref: { script: walletScript, hash: walletHash, utxo: walletRefUtxo },
    address: walletAddress,
    spenders,
    utxo: minted,
    state: { period: 0, ada: 0n, assets: {} },
  };

  // ----- the treasury's stake credential -----------------------------------
  //
  // Registration is the credential's own permissionless rule: the
  // deposit-carrying `RegisterCredential` is what makes the ledger ask its
  // `publish` handler. The credential must be registered for the DAO's
  // delegation certificate to be presentable at all.
  scenario("the treasury's stake credential");
  const stakeAddress = rewardAddressOf(stakeHash);
  await accepted(
    `register the treasury's script stake credential (RegisterCredential, deposit ${KEY_DEPOSIT} lovelace)`,
    funder,
    [stakeRegistrationPart({ stake: stakeCredential, deposit: KEY_DEPOSIT })],
    reservable,
  );

  // ----- the upgrade registry ----------------------------------------------
  //
  // A registry's `current` value is a `Map<own_hash, delegate_hash>` with
  // nowhere to carry a delay, so our fork takes the timelock as a deployment
  // parameter (floored at `min_apply_delay` *at mint*). The apply is the
  // permissionless `treasury_apply` authorizer, as in the other flows - unless
  // the caller names an authorizer of its own (`DeployOptions.registryAuth`),
  // which is how one deployment per client gives each client a registry of its
  // own.
  const applyScript = useValidator("treasury_apply.withdraw", [SETTINGS_TOKEN_NAME]);
  const applyAuthHash = resolveScriptHash(applyScript.code, applyScript.version);
  const registryAuth: RegistryAuth = options.registryAuth ?? {
    credential: { kind: "script", hash: applyAuthHash },
    authorizer: { scriptCbor: applyScript.code, redeemer: mConStr0([]) },
  };
  const applyAuth: Credential = registryAuth.credential;
  const applyAuthorizer: ScriptAuthorizer | undefined = registryAuth.authorizer;
  // A script credential is satisfied by its own withdraw-0, whose reward account
  // has to exist; a key credential is satisfied by a signature, and the launch
  // below is signed by the funder, so there is nothing to register for one.
  const applyRegistered =
    applyAuth.kind === "script"
      ? await registerScriptCredential(provider, funder, applyAuth.hash, reservable)
      : false;
  /** What the log names the registry's authorizer by: the default keeps its own label. */
  const applyAuthLabel =
    applyAuth.kind === "script" && applyAuth.hash === applyAuthHash
      ? `treasury_apply ${applyAuthHash.slice(0, 12)}...`
      : `${applyAuth.kind === "script" ? "Script" : "Key"}(${applyAuth.hash.slice(0, 12)}...)`;

  // The registry's seed was chosen with every other one, before anything was
  // built, and has been held out of every transaction since (see `held`).
  const registryParams = [
    outputRefToData(registrySeed.input),
    credentialToData(funderCred),
    credentialToData(applyAuth),
    applyDelayMs,
    SETTINGS_TOKEN_NAME,
  ];
  const registryScript = useValidator("treasury_registry_settings.spend", registryParams);
  const registryMintScript = useValidator("treasury_registry_settings.mint", registryParams);
  const registryAddr = serializePlutusScript(registryScript, undefined, NETWORK_ID).address;
  const registryPolicy = resolveScriptHash(registryScript.code, registryScript.version);
  const modules: Registry = options.registry ?? new Map();
  const registryHash = await landTx(
    provider,
    "launch the upgrade registry",
    async () => {
      await requireSeed(registrySeed, "upgrade registry");
      return buildWith(
        provider,
        funder,
        launchParts({
          script: registryMintScript,
          seedUtxo: registrySeed,
          datum: { current: registryToData(modules), next: null, nextApply: null },
          applyAuth,
          authorizer: applyAuthorizer,
          minUtxoLovelace: REGISTRY_MIN_LOVELACE,
          networkId: NETWORK_ID,
        }),
        await reservableWith(registrySeed)(),
      );
    },
    [funder],
    log,
  );
  txIds.push(registryHash);
  const registryUtxo = await scriptOutputOf(provider, registryHash, registryAddr);
  log(
    `  registry at ${registryAddr} (policy ${registryPolicy.slice(0, 12)}..., ` +
      `${modules.size} registered module(s), timelock ${applyDelayMs} ms, ` +
      `apply_auth = ${applyAuthLabel} ` +
      `registered: ${applyRegistered})`,
  );

  return {
    adopted: false,
    txIds,
    provider,
    funder,
    dao,
    interval,
    config: {
      script: configScript,
      policy: configPolicy,
      address: configAddr,
      utxo: configUtxo,
      datum: configDatum,
      applyDelayMs: configApplyDelayMs,
    },
    settings: {
      script: treasurySettings,
      policy: treasuryPolicy,
      address: treasuryAddr,
      utxo: treasuryUtxo,
      applyDelayMs,
    },
    wallet,
    walletScript,
    walletHash,
    walletAddress,
    stakeCredential,
    stakeHash,
    stakeAddress,
    registry: {
      script: registryScript,
      mintScript: registryMintScript,
      policy: registryPolicy,
      address: registryAddr,
      utxo: registryUtxo,
      modules,
    },
    operatorEffect,
    operatorEffectHash,
    delegationEffectHash,
    refs,
    spenders,
    initialDatum,
    minted,
    mintTx: mintHash,
    addresses: {
      settings: treasuryAddr,
      wallet: walletAddress,
      stakeCredential: stakeAddress,
      proposal: dao.proposalAddr,
      vote: dao.voteAddr,
      registry: registryAddr,
      index: indexAddr,
    },
  };
}
