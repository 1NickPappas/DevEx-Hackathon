/**
 * Bring the demo up: deploy the two preconfigured DAOs, leave them in the state
 * the demo reads, and write the two files that carry what the chain cannot.
 *
 * One command, from a clean checkout and a funded wallet to a demo a judge can
 * open:
 *
 *   just demo-boot                     # local devnet (INDEXER_URL is a URL)
 *   INDEXER_URL= just demo-boot        # preprod, through Demeter
 *
 * It is env-driven and never branches on the network itself: the same code
 * deploys both, because the difference is only the chain seam `devnet.ts`
 * already reads (`INDEXER_URL`).
 *
 * What it produces, in order:
 *
 *  1. **Project X** (the flagship) with all six bounds, 3-of-5 operators, an
 *     apply delay and a fee beneficiary, and **Second community** with three of
 *     them. (`boundsFor` attaches the asset allow-list unconditionally, so a
 *     no-asset DAO carries four: recipient allow-list, ADA epoch cap, asset
 *     allow-list, service-fee rate cap.)
 *  2. State the demo reads as live, in this priority order. Each step is
 *     attempted and a failure is reported as **skipped** rather than aborting
 *     the run - a deployment is the expensive part, and it has already landed
 *     by then:
 *       a. one in-bounds spend on the flagship, so its epoch reads partly spent;
 *       b. a change queued behind the timelock (`Propose` on the fee terms);
 *       c. a proposal left in `Voting`, with its vote cast.
 *  3. `ui/src/preprod/daos.json` - the display text only a deployment knows,
 *     keyed by the entry's asset name (see the shared labels contract).
 *  4. `../.env`, through `treasuryKeys`/`writeEnv`: the ids, transactions and
 *     addresses of both deployments.
 *
 * Discovery is then read **back off the chain** in one query, so a run that
 * printed "deployed" but produced no entry fails here rather than at judging
 * time.
 */

import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  type Asset,
  MeshWallet,
  deserializeAddress,
  type PartsInput,
  pubKeyAddress,
  referenceInput,
  resolveScriptHash,
  serializeAddressObj,
  stringToHex,
  type UTxO,
} from "@meshsdk/core";
import {
  feeCapScript,
  proposeParts,
  walletDepositParts,
} from "@contracts-library/meshjs";

import {
  decodeSettingsDatum,
  decodeTreasurySettings,
  decodeWalletSpenders,
  type SettingsDatumValue,
  toMeshData
} from "../../src/flows/chain-recover.js";
import {
  fundStakeToken,
  openProposalRound,
  proposalTimings
} from "../../src/flows/dao-round.js";
import {
  devnetFunder,
  makeProvider,
  NETWORK_NAME,
  ON_DEVNET,
  STORE_URL_DISPLAY,
  type YaciProvider
} from "../lib/devnet.js";
import {
  type Account,
  buildWith,
  chainNowMs,
  confirmedUtxo,
  describeError,
  devnetEpochMs,
  devnetSlotConfig,
  landTx,
  NETWORK_ID,
  newTxBuilder,
  spendableUtxos,
  partsAt,
} from "../../src/flows/chain.js";
import {
  adoptTreasury,
  type Bound,
  type BoundContext,
  boundsFor,
  type DaoConfig,
  deployTreasury,
  type DeployedTreasury,
  capPeriodWindow,
  periodEnd,
  REF_SCRIPT_COIN,
  subtractAssets,
  treasurySettingsData,
  WALLET_MIN_COIN,
  WALLET_TOKEN_NAME,
  walletDatumFor,
  walletStateOf,
  type WalletState
} from "../../src/flows/deploy.js";
import {
  type DirectoryEntry,
  entriesAtIndex,
  indexAddress
} from "../../src/flows/entry.js";
import {
  ALWAYS_TRUE,
  mintTestTokenParts
} from "../../src/flows/fixtures.js";
import { ENV_PATH, recordPrefix, treasuryKeys, writeEnv } from "../lib/treasury-env.js";
import { walletSpendPartsWithReferences } from "../../src/flows/deploy.js";
import { payerAddresses } from "../treasury/assemble.js";

// ------------------------------------------------------------------ constants

const ADA = 1_000_000n;
const HERE = dirname(fileURLToPath(import.meta.url));

/** Where the UI reads its display text. Written here, never by hand. */
const LABELS_PATH = join(HERE, "..", "..", "..", "ui", "src", "preprod", "daos.json");

/**
 * One row of the labels file, keyed by the entry's asset name: display text
 * only, plus the deployment's own words for its bounds (the chain carries the
 * scripts, not what the community calls them).
 */
interface DaoLabel {
  /**
   * The chain this row describes. The file carries every network's rows, and a
   * boot only ever rewrites its own - the deployed bundle reads this file.
   */
  network: string;
  name: string;
  tagline: string;
  about: string;
  operatorsLabel: string;
  bounds: Record<string, string>;
}

/**
 * The operators. Fixed, throwaway, and *in this file* because there is nowhere
 * else to put them: a judge has no operator key, so the demo has to ship one.
 *
 * That is not a hole in the demo, it is the demo. The on-chain bounds are what
 * limit what these keys can do - the whole point of the product is that an
 * operator, including a leaked one, moves funds only inside the allow-list and
 * under the caps. The treasuries' balances are kept small; the refusals are the
 * proof.
 *
 * Operator 0 is the demo operator a signed in-browser flow would use; the rest
 * exist so the M-of-N floor is real (3-of-5 on the flagship, 2-of-3 on the
 * second community).
 */
const OPERATOR_MNEMONICS: string[] = [
  "toward coin chase kite raw inmate soon search wagon safe until tray catalog fresh burst flash leisure mimic valley toilet metal cost tomorrow calm",
  "brick use twin engine return demise build ridge mother genuine tenant review mystery hawk involve satoshi cluster candy soon brisk possible shaft sadness bottom",
  "estate breeze tower vocal panda general satisfy predict expire husband broom taxi horror layer pottery uphold powder case swift shop must unfold iron blouse",
  "mother bridge bubble focus theory inhale seven grain sketch old code wink civil faith dove census nice act carpet immense quantum rebel solution foil",
  "unveil average issue glad photo rocket heavy regret tattoo nominee boss cage tennis gate uphold almost raise harsh page wrist point flat uncover adapt",
];

/** The flagship is 3-of-5; the second community 2-of-3. */
const FLAGSHIP_THRESHOLD = 3;
const SECOND_THRESHOLD = 2;
/** The ADA epoch cap bound the flagship is deployed with. */
const ADA_CAP = 100n * ADA;
/** The per-asset epoch cap on the flagship's one test token. */
const TOKEN_CAP = 1_000;
/** The governed service fee, in basis points (2%). */
const FEE_BPS = 200;
/** The governed apply delay: a change is queued for an hour, not applied. */
const APPLY_DELAY_SECS = 3_600;
/** The wallet's per-transaction fee cap: the flagship's sixth bound. */
const TX_FEE_CAP = 5_000_000n;

/** The flagship's asset, under the always-true fixture policy. */
const TOKEN_NAME = stringToHex("demo");

/**
 * ADA moved into the flagship's treasury, so a spend has something to move.
 *
 * The figure is not arbitrary. The ADA epoch cap counts the wallet's *net
 * outflow* (wallet inputs minus wallet outputs at the credential), so a payout
 * can only be refused *by the cap* if the wallet could afford to make it: with
 * `ADA_CAP` at 100 ADA, the balance has to clear 100 ADA after the rebalance
 * below - here `5 (mint) + 150 - 40 = 115 ADA`. That leaves the refusal case at
 * a ~80 ADA payout: above the 60 ADA the period has left, and well inside the
 * 110 ADA the wallet can actually pay. A smaller deposit (80 ADA -> 45 ADA
 * balance) has no such case at all: every payout big enough to trip the cap
 * would be too big to fund, so the bound could never fire.
 */
const DEPOSIT = 150n * ADA;
/** The in-bounds rebalance step (a) lands. */
const REBALANCE = 40n * ADA;
/** Slack for ~35 transactions' fees and min-UTxO rounding. */
const STEP_FEES = 30n * ADA;
/**
 * What the demo's *submitted* spend needs to pay its own fee.
 *
 * A submitted in-bounds spend cannot pay from the deployer's address (that key
 * must never ship in a bundle), so it pays from an operator's - and the payer's
 * change output lands on the payer's own address, which the deployment's
 * recipient allow-list has to admit. The configuration already allow-lists the
 * venue operator's enterprise address, so the boot funds that one and records
 * it. The figure covers a fee and the change output's min-UTxO; the floor keeps
 * the funding idempotent, so a re-run sends nothing.
 */
const PAYER_FUNDS = 20n * ADA;
const PAYER_FLOOR = 5n * ADA;
/**
 * Per DAO, the UTxOs a deployment parks and never gets back: its 3 ADA
 * directory entry, the DAO settings instance (3), the fee terms (3), the wallet
 * config (3), the wallet itself (5), and the registry (3).
 */
const PER_DAO_FIXED = 20_000_000n;

/** Bound tags, as `boundsFor` and the demo's extra bound name them. */
const TX_FEE_CAP_TAG = "transaction-fee cap";
const ASSET_ALLOW_LIST_TAG = "asset allow-list";
const SERVICE_FEE_CAP_TAG = "service-fee rate cap";

/**
 * How big the demo is, and what that costs.
 *
 * Every bound is a reference-script UTxO parking 50 ADA the funder never gets
 * back, the wallet's own script is one more, and each deployment also asks the
 * funder to hold a reserve while it runs - so the full demo is ~1220 ADA of
 * float, more than a funded preprod wallet usually holds. Size is therefore a
 * named preset, and every field of it is overridable from `../.env`:
 *
 *   DEMO_PRESET=full|lean|pair-lean|solo|reader   (default `full`)
 *   DEMO_FLAGSHIP_ASSETS=0|1    the flagship's test asset and per-asset cap
 *   DEMO_OMIT_BOUNDS=<tag,...>  flagship bounds to leave out
 *   DEMO_OMIT_SECOND_BOUNDS=<tag,...>
 *   DEMO_SECOND=0|1             deploy the second community at all
 *   DEMO_RESERVE_ADA=<n>        the per-deployment reserve (held, not spent)
 *
 * Every one of those is *read* only. The run writes what it did - the preset it
 * used, and `DEMO_DAOS=1|2` for `demo-check` - so a record never reconfigures
 * the next run, and a bare `just demo-boot` is whatever `DEMO_PRESET` says.
 *
 * `just demo-boot --presets` prints every preset's exact requirement without
 * touching the chain.
 */
interface Preset {
  /** Flagship bound tags to leave out. */
  omitFlagship: string[];
  /** Whether the flagship carries its test asset (and its per-asset epoch cap). */
  flagshipAssets: boolean;
  /** The second community's omissions, or `null` to deploy the flagship alone. */
  second: { omit: string[] } | null;
  /** Lovelace held, not spent, per deployment (`DeployOptions.reserveLovelace`). */
  reserve: bigint;
}

const PRESETS: Record<string, Preset> = {
  full: {
    omitFlagship: [],
    flagshipAssets: true,
    second: { omit: [] },
    reserve: 200n * ADA,
  },
  lean: {
    omitFlagship: [TX_FEE_CAP_TAG],
    flagshipAssets: true,
    second: { omit: [] },
    reserve: 100n * ADA,
  },
  "pair-lean": {
    omitFlagship: [TX_FEE_CAP_TAG, ASSET_ALLOW_LIST_TAG],
    flagshipAssets: false,
    second: { omit: [ASSET_ALLOW_LIST_TAG, SERVICE_FEE_CAP_TAG] },
    reserve: 0n,
  },
  solo: {
    omitFlagship: [],
    flagshipAssets: true,
    second: null,
    reserve: 0n,
  },
  reader: {
    omitFlagship: [TX_FEE_CAP_TAG, ASSET_ALLOW_LIST_TAG],
    flagshipAssets: false,
    second: null,
    reserve: 0n,
  },
};

/** What a run needs in the funder's balance, from the deployment's own arithmetic. */
function requiredLovelace(
  preset: Preset,
  counts: { flagship: number; second: number | null },
): bigint {
  const perDao = (bounds: number): bigint =>
    BigInt(bounds + 1) * BigInt(REF_SCRIPT_COIN) + preset.reserve;
  const daos = counts.second === null ? 1 : 2;
  return (
    perDao(counts.flagship) +
    (counts.second === null ? 0n : perDao(counts.second)) +
    DEPOSIT +
    STEP_FEES +
    BigInt(daos) * PER_DAO_FIXED
  );
}

/** The preset named by the environment, with every field overridable. */
function resolvePreset(env: NodeJS.ProcessEnv = process.env): {
  name: string;
  preset: Preset;
} {
  const name = env.DEMO_PRESET?.trim() || "full";
  const base = PRESETS[name];
  if (base === undefined) {
    throw new Error(
      `DEMO_PRESET=${JSON.stringify(name)} is not a preset; try ` +
        `${Object.keys(PRESETS).join(", ")}`,
    );
  }
  const tags = (value: string | undefined, fallback: string[]): string[] =>
    value === undefined
      ? fallback
      : value
          .split(",")
          .map((tag) => tag.trim())
          .filter((tag) => tag !== "");

  const wantsSecond =
    env.DEMO_SECOND === "0" ? false : env.DEMO_SECOND === "1" ? true : base.second !== null;

  let reserve = base.reserve;
  const reserveAda = env.DEMO_RESERVE_ADA?.trim();
  if (reserveAda !== undefined && reserveAda !== "") {
    const ada = Number(reserveAda);
    if (!Number.isFinite(ada) || ada < 0) {
      throw new Error(`DEMO_RESERVE_ADA=${JSON.stringify(reserveAda)} is not a non-negative number`);
    }
    reserve = BigInt(Math.round(ada * 1e6));
  }

  return {
    name,
    preset: {
      omitFlagship: tags(env.DEMO_OMIT_BOUNDS, base.omitFlagship),
      flagshipAssets:
        env.DEMO_FLAGSHIP_ASSETS === undefined
          ? base.flagshipAssets
          : env.DEMO_FLAGSHIP_ASSETS !== "0",
      second: wantsSecond
        ? { omit: tags(env.DEMO_OMIT_SECOND_BOUNDS, base.second?.omit ?? []) }
        : null,
      reserve,
    },
  };
}

/** The bound tags a configuration plus `extra` publishes, before omissions. Pure. */
function boundTags(config: DaoConfig, extra: string[] = []): string[] {
  const zero = "0".repeat(56);
  return [
    ...boundsFor(config, {
      wallet: { kind: "script", hash: zero },
      walletTokenName: WALLET_TOKEN_NAME,
      treasuryPolicy: zero,
      interval: 600_000,
    }).map((bound) => bound.tag),
    ...extra,
  ];
}

/**
 * The bound count each deployment publishes under `preset`.
 *
 * Only the asset list moves the count (`boundsFor` attaches one allow-list plus
 * one cap per asset), so a synthetic configuration is exact - and `main`
 * asserts the count against what the deployment actually published, so this
 * cannot drift from the real configuration.
 */
function presetCounts(preset: Preset): { flagship: number; second: number | null } {
  const hash = "0".repeat(56);
  const shape = (withAsset: boolean, threshold: number): DaoConfig => ({
    threshold,
    operators: [hash],
    recipients: [hash],
    adaCap: 1_000_000,
    assets: withAsset ? [{ unit: `${hash}00`, cap: 1 }] : [],
    feeBps: 1,
    feeBeneficiary: hash,
    applyDelaySecs: 1,
  });
  const flagship = boundTags(shape(preset.flagshipAssets, FLAGSHIP_THRESHOLD), [
    TX_FEE_CAP_TAG,
  ]).filter((tag) => !preset.omitFlagship.includes(tag));
  const second =
    preset.second === null
      ? null
      : boundTags(shape(false, SECOND_THRESHOLD)).filter(
          (tag) => !(preset.second?.omit ?? []).includes(tag),
        );
  return {
    flagship: flagship.length,
    second: second === null ? null : second.length,
  };
}

/** One line of a preset: its size and its reserve. */
function describeCounts(
  preset: Preset,
  counts: { flagship: number; second: number | null },
): string {
  return (
    `flagship ${counts.flagship} bound(s)` +
    (counts.second === null
      ? ", no second community"
      : `, second community ${counts.second} bound(s)`) +
    `, ${Number(preset.reserve) / 1e6} ADA reserve each`
  );
}

/**
 * Print a deployment's size, and fail when it is not what the preset counted -
 * the cost figures printed above are only honest while the two agree.
 */
function reportBounds(label: string, published: number, expected: number): void {
  if (published !== expected) {
    throw new Error(
      `${label}: the deployment published ${published} reference scripts but the ` +
        `preset counted ${expected}, so the figures printed above are wrong`,
    );
  }
  console.log(`  ${published} bounds + the wallet's own script, published`);
}

/** Every preset, its size, and what the funder has to hold for it. */
function printPresets(): void {
  console.log("presets (`DEMO_PRESET=<name>` in ../.env; every field overridable):");
  console.log("");
  for (const [name, preset] of Object.entries(PRESETS)) {
    const counts = presetCounts(preset);
    console.log(
      `  ${name.padEnd(10)} ${describeCounts(preset, counts).padEnd(66)} -> ` +
        `${Number(requiredLovelace(preset, counts)) / 1e6} ADA`,
    );
  }
  console.log("");
  console.log(
    "A deployment parks 50 ADA per published reference script (the wallet's own " +
      "counts as one) and holds the reserve while it runs; the deposit and fees " +
      "are one-off. The reserve is held, not spent.",
  );
}

/** A phase length in words: seconds below an hour, hours above. */
const humanMs = (ms: number): string =>
  ms >= 3_600_000 ? `${ms / 3_600_000} h` : `${ms / 1000} s`;

// ------------------------------------------------------------------- helpers

const short = (hash: string): string => `${hash.slice(0, 16)}...`;

/** Lovelace in one UTxO's amount list. */
const lovelaceOf = (utxo: UTxO): bigint =>
  BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

/** Lovelace across a UTxO set. */
const lovelaceIn = (utxos: UTxO[]): bigint =>
  utxos.reduce((sum, utxo) => sum + lovelaceOf(utxo), 0n);

/** A throwaway key from a fixed phrase: signs, and is never funded on preprod. */
async function keyAccount(
  provider: YaciProvider,
  phrase: string,
): Promise<Account> {
  const wallet = new MeshWallet({
    networkId: NETWORK_ID,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: phrase.split(/\s+/) },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  const { pubKeyHash } = deserializeAddress(address);
  return {
    wallet,
    address,
    keyHash: pubKeyHash,
    enterpriseAddress: serializeAddressObj(pubKeyAddress(pubKeyHash), NETWORK_ID),
  };
}

// -------------------------------------------------------------------- config

/** The flagship: a 3-of-5 committee, an hour-long timelock, and its test asset. */
function flagshipConfig(
  operators: Account[],
  recipients: string[],
  tokenUnit: string,
  withAsset: boolean,
): DaoConfig {
  return {
    threshold: FLAGSHIP_THRESHOLD,
    operators: operators.map((o) => o.keyHash),
    recipients,
    adaCap: Number(ADA_CAP),
    assets: withAsset ? [{ unit: tokenUnit, cap: TOKEN_CAP }] : [],
    feeBps: FEE_BPS,
    feeBeneficiary: operators[4]!.keyHash,
    applyDelaySecs: APPLY_DELAY_SECS,
  };
}

/** The second community: no assets, and nothing queued or proposed. */
function secondConfig(operators: Account[], recipients: string[]): DaoConfig {
  return {
    threshold: SECOND_THRESHOLD,
    operators: operators.slice(0, 3).map((o) => o.keyHash),
    recipients,
    adaCap: Number(20n * ADA),
    assets: [],
    feeBps: FEE_BPS,
    feeBeneficiary: operators[2]!.keyHash,
    applyDelaySecs: APPLY_DELAY_SECS,
  };
}

// ----------------------------------------------------------------------- main

/**
 * The labels file as it is on disk. A run **adds to** it rather than replacing
 * it: the file carries every network's rows, and a boot on one chain must not
 * delete the other chain's - a deployed bundle reads this file.
 */
async function readLabels(): Promise<Record<string, DaoLabel>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(LABELS_PATH, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, DaoLabel>;
  } catch {
    return {};
  }
}

/** Write the labels file back, in the order it was read (new rows appended). */
async function writeLabels(labels: Record<string, DaoLabel>): Promise<void> {
  await writeFile(LABELS_PATH, `${JSON.stringify(labels, null, 2)}\n`);
}

/**
 * The flagship's extra bound: a cap on the transaction fee, so the demo can
 * prove that bound too. Shared by the deployment and by the guard's adoption
 * probe, which has to build exactly the same bound to recognise a deployment
 * that is already on chain.
 */
function flagshipExtraBounds({ wallet, walletTokenName }: BoundContext): Bound[] {
  return [
    {
      tag: TX_FEE_CAP_TAG,
      script: feeCapScript({ wallet, walletTokenName, maxFee: Number(TX_FEE_CAP) }),
      next: () => 0,
    },
  ];
}

async function main(): Promise<void> {
  if (process.argv.includes("--presets")) {
    printPresets();
    return;
  }
  const { name, preset } = resolvePreset();
  const provider = makeProvider();
  console.log(`network:  ${NETWORK_NAME}${ON_DEVNET ? " (local devnet)" : ""}`);
  console.log(`chain:    ${STORE_URL_DISPLAY}`);
  console.log(`index:    ${indexAddress()} (derived from blueprint/plutus.json)`);
  const phases = proposalTimings();
  console.log(
    `phases:   draft ${humanMs(phases.draftLength)}, vote ${humanMs(phases.votingLength)}, ` +
      `tally ${humanMs(phases.tallyLength)} (DEMO_PROPOSAL_PHASES_MS overrides)`,
  );

  // How big this run is, and what it costs - all local arithmetic, so a run that
  // cannot afford itself says so before it reads anything. The bound count comes
  // from `boundsFor` on a synthetic configuration and is asserted against what
  // the deployment published, so the two cannot drift apart.
  const counts = presetCounts(preset);
  const required = requiredLovelace(preset, counts);
  console.log(`preset:   ${name} - ${describeCounts(preset, counts)}`);

  // The operator set both DAOs are pinned to, and the addresses the flagship's
  // recipient allow-list has to admit for a spend to be buildable.
  const operators = await Promise.all(
    OPERATOR_MNEMONICS.map((phrase) => keyAccount(provider, phrase)),
  );
  // `minLovelace` off a devnet is the deployment floor: the preset decides how
  // many reference scripts this run publishes, so it decides the floor. On a
  // devnet the default (a 5000 ADA faucet threshold) is left alone.
  const funder = await devnetFunder(provider, ON_DEVNET ? undefined : required);
  const payerAllowed = await payerAddresses(funder);
  const fixturePolicy = resolveScriptHash(ALWAYS_TRUE.cbor, "V3");
  const tokenUnit = fixturePolicy + TOKEN_NAME;
  const venue = operators[3]!;
  const beneficiary = operators[4]!;
  const flagshipDao = flagshipConfig(
    operators,
    [...payerAllowed, venue.enterpriseAddress, beneficiary.enterpriseAddress],
    tokenUnit,
    preset.flagshipAssets,
  );
  const secondDao =
    preset.second === null
      ? null
      : secondConfig(operators, [...payerAllowed, venue.enterpriseAddress]);

  // The funder's UTxOs, read from the chain rather than from the wallet cache
  // (a deployment spends UTxOs it created a second ago). What the guard has to
  // measure is the **spendable** balance: the reference scripts earlier
  // deployments published are ordinary UTxOs at this same address, 50 ADA each,
  // and may never be an input - so a wallet can hold thousands of ADA and still
  // have nothing to pay a fee with.
  const readFunder = async (): Promise<{ total: bigint; free: UTxO[] }> => {
    const utxos = await provider.fetchAddressUTxOs(funder.address);
    return { total: lovelaceIn(utxos), free: spendableUtxos(utxos) };
  };
  let { total, free } = await readFunder();

  /**
   * The funder's UTxOs as the chain holds them, without the reference scripts
   * the deployments published: those 50 ADA UTxOs are what every spend of the
   * treasury reads, and nothing may spend them.
   */
  const spendable = async (): Promise<UTxO[]> =>
    spendableUtxos(await provider.fetchAddressUTxOs(funder.address));

  /**
   * Build, sign, submit and wait, rebuilding around an input set the chain has
   * moved on (`landTx` tells the two meanings of "All inputs are spent" apart).
   */
  const submit = (
    label: string,
    build: (nowMs: number) => Promise<string>,
    signers: Account[],
  ): Promise<string> =>
    landTx(provider, label, build, signers, (message) => console.log(`  ${message}`));
  console.log(`funder:   ${funder.address}`);
  console.log(
    `balance:  ${Number(total) / 1e6} ADA, ${Number(lovelaceIn(free)) / 1e6} of it spendable`,
  );

  // What this run will actually spend. A deployment already on chain is adopted
  // rather than redeployed, so its reference scripts stay parked, its reserve is
  // not held and its fixed costs are not paid again; and the deposit is only
  // paid when the flagship's treasury is not funded already. Probing here - the
  // same probe `deployTreasury({ adopt: true })` makes, silently - is what keeps
  // a resume on a nearly-swept wallet from being refused for money it will never
  // spend. `interval` is read once and handed to both, so the bounds the probe
  // rebuilds are the bounds the deployment will publish.
  const interval = await devnetEpochMs(provider);
  const adoptOptions = {
    provider,
    funder,
    interval,
    reserveLovelace: preset.reserve,
    log: () => {},
  };
  const adoptedFlagship = await adoptTreasury(flagshipDao, {
    ...adoptOptions,
    omitBounds: preset.omitFlagship,
    extraBounds: flagshipExtraBounds,
  });
  const secondOnChain =
    secondDao === null || preset.second === null
      ? true
      : (await adoptTreasury(secondDao, {
          ...adoptOptions,
          omitBounds: preset.second.omit,
        })) !== null;
  const perDao = (bounds: number): bigint =>
    BigInt(bounds + 1) * BigInt(REF_SCRIPT_COIN) + preset.reserve + PER_DAO_FIXED;
  const treasuryFunded =
    adoptedFlagship !== null &&
    lovelaceIn(await provider.fetchAddressUTxOs(adoptedFlagship.walletAddress)) > WALLET_MIN_COIN;
  const missing =
    (adoptedFlagship === null ? perDao(counts.flagship) : 0n) +
    (secondOnChain || counts.second === null ? 0n : perDao(counts.second)) +
    (treasuryFunded ? 0n : DEPOSIT) +
    STEP_FEES;
  console.log(
    `required: ${Number(missing) / 1e6} ADA` +
      (missing === required ? "" : ` of the preset's ${Number(required) / 1e6}`) +
      ` (reference scripts + reserves, a ${Number(DEPOSIT) / 1e6} ADA treasury deposit, ` +
      `~${Number(STEP_FEES) / 1e6} ADA of fees; \`just demo-boot --presets\` lists the sizes)`,
  );
  if (lovelaceIn(free) < missing && ON_DEVNET) {
    // A devnet has a faucet and this is what it is for: a long-lived devnet
    // accumulates reference scripts at the funder's address, so ask for coins
    // rather than failing a run whose ADA is all parked.
    console.log(
      `spendable ${lovelaceIn(free)} lovelace is short of ${required}; asking the faucet`,
    );
    await provider.addressTopup(funder.address, "10000");
    for (let waited = 0; lovelaceIn(free) < missing && waited < 30_000; waited += 1_000) {
      await delay(1_000);
      ({ total, free } = await readFunder());
    }
    console.log(
      `balance:  ${Number(total) / 1e6} ADA, ${Number(lovelaceIn(free)) / 1e6} of it spendable`,
    );
  }
  if (lovelaceIn(free) < missing) {
    throw new Error(
      `the funding wallet holds ${Number(total) / 1e6} ADA, only ` +
        `${Number(lovelaceIn(free)) / 1e6} ADA of it spendable, and the \`${name}\` preset ` +
        `needs ${Number(missing) / 1e6} ADA of spendable funds before it starts: ` +
        `${counts.flagship + 1} x 50 ADA of reference scripts` +
        (counts.second === null ? "" : ` + ${counts.second + 1} x 50`) +
        `, ${Number(preset.reserve) / 1e6} ADA of reserve per deployment, ` +
        `${Number(DEPOSIT) / 1e6} ADA into the flagship's treasury, and fees - less ` +
        `whatever is already on chain and adopted. Reference scripts already ` +
        `published at ${funder.address} are parked and cannot pay for this. Fund ` +
        `the wallet, or pick a smaller preset: just demo-boot --presets`,
    );
  }


  // The labels file is per network: a boot on one chain must not delete the
  // other chain's rows, because a deployed bundle reads this file.
  const labels = await readLabels();

  /** The index entry one deployment published, from the one discovery query. */
  const entryOf = async (mintTx: string): Promise<DirectoryEntry> => {
    const entry = (await entriesAtIndex(provider)).find(
      (candidate) => candidate.utxo.input.txHash === mintTx,
    );
    if (entry === undefined) {
      throw new Error(
        `the deployment minted by ${short(mintTx)} is not at the index address ` +
          `${indexAddress()} yet`,
      );
    }
    return entry;
  };

  /** The mnemonics behind a configuration's operator key hashes, in its order. */
  const mnemonicsFor = (config: DaoConfig): string =>
    config.operators
      .map((hash) => OPERATOR_MNEMONICS[operators.findIndex((o) => o.keyHash === hash)] ?? "")
      .join(",");

  /**
   * Write everything a landing deployment owns - its labels row, its record
   * keys, and its own addresses - **as it lands**, so an abort later in the run
   * cannot orphan a deployment that cost hundreds of ADA.
   */
  const recordDeployment = async (p: {
    title: string;
    section: string;
    deployment: DeployedTreasury;
    config: DaoConfig;
    extra: Record<string, string>;
    display: Omit<DaoLabel, "network">;
  }): Promise<DirectoryEntry> => {
    const entry = await entryOf(p.deployment.mintTx);
    labels[entry.name] = { ...p.display, network: NETWORK_NAME };
    await writeLabels(labels);
    const prefix = recordPrefix(NETWORK_NAME, p.section);
    const mnemonicKey = `${prefix}DEMO_OPERATOR_MNEMONICS`;
    const updates: Record<string, string> = {
      ...p.extra,
      [`${prefix}OPERATORS`]: p.config.operators.join(","),
      // Throwaway testnet keys, for the local submitted-path test only. A build
      // must never bake them in: the deployed bundle ships no signing keys and
      // signs with the visitor's own browser wallet.
      [mnemonicKey]: mnemonicsFor(p.config),
      [`${prefix}PAYER_OPERATOR_INDEX`]: String(operators.indexOf(venue)),
      [`${prefix}PAYER_ADDRESS`]: venue.enterpriseAddress,
      ...treasuryKeys(
        {
          id: entry.name,
          txId: p.deployment.mintTx,
          network: NETWORK_NAME,
          addresses: p.deployment.addresses,
        },
        funder.address,
        p.section,
      ),
    };
    writeEnv(updates, {
      [mnemonicKey]:
        "# Throwaway testnet operator keys, for LOCAL TESTS ONLY. Never build these " +
        "into a bundle: the deployed demo ships no signing keys and signs with the " +
        "visitor's own browser wallet. `VITE_DEMO_OPERATOR_MNEMONICS` is set by hand " +
        "when running the submitted-path test.",
    });
    console.log("");
    console.log(
      `=== ${p.title}: ${p.deployment.adopted ? "adopted from the chain" : "deployed"} ===`,
    );
    console.log(`  id:  ${entry.name} (mint ${short(p.deployment.mintTx)})`);
    for (const [role, address] of Object.entries(p.deployment.addresses)) {
      console.log(`  ${role.padEnd(15)} ${address}`);
    }
    console.log(`  record: ${ENV_PATH} and ${LABELS_PATH} (written now, not at the end)`);
    return entry;
  };

  console.log("");
  console.log(
    `=== the flagship (${counts.flagship} bounds, ` +
      `${FLAGSHIP_THRESHOLD}-of-${operators.length} operators) ===`,
  );
  const flagship = await deployTreasury(flagshipDao, {
    provider,
    funder,
    interval,
    adopt: true,
    log: (message) => console.log(`  ${message}`),
    omitBounds: preset.omitFlagship,
    reserveLovelace: preset.reserve,
    extraBounds: flagshipExtraBounds,
  });
  reportBounds("flagship", flagship.refs.length, counts.flagship);
  const flagshipEntry = await recordDeployment({
    title: "the flagship (Project X)",
    section: "",
    deployment: flagship,
    config: flagshipDao,
    extra: {
      [`${recordPrefix(NETWORK_NAME)}PRESET`]: name,
      [`${recordPrefix(NETWORK_NAME)}DAOS`]: "1",
    },
    display: {
      name: "Project X",
      tagline: "The treasury this repository deploys and proves.",
      about:
        `A real bounded treasury: a ${FLAGSHIP_THRESHOLD}-of-${operators.length} operator ` +
        `committee, ${counts.flagship} spending bounds written on the chain, and fees ` +
        "governed by a timelocked settings instance. Everything on its page - the " +
        "balance, this epoch's spend against each cap, the operators, the queued change, " +
        "the proposals - is read from the chain with no service behind it.",
      operatorsLabel: "the liquidity committee",
      bounds: Object.fromEntries(flagship.spenders.map((s) => [s.ref.hash, s.tag])),
    },
  });

  const secondCount = counts.second;
  let second: DeployedTreasury | null = null;
  let secondEntry: DirectoryEntry | undefined;
  if (secondDao !== null && preset.second !== null && secondCount !== null) {
    console.log("");
    console.log(
      `=== the second community (${secondCount} bounds, ` +
        `${SECOND_THRESHOLD}-of-3 operators) ===`,
    );
    second = await deployTreasury(secondDao, {
      provider,
      funder,
      interval,
      adopt: true,
      log: (message) => console.log(`  ${message}`),
      omitBounds: preset.second.omit,
      reserveLovelace: preset.reserve,
    });
    reportBounds("the second community", second.refs.length, secondCount);
    secondEntry = await recordDeployment({
      title: "the second community",
      section: "SECOND_",
      deployment: second,
      config: secondDao,
      extra: { [`${recordPrefix(NETWORK_NAME)}DAOS`]: "2" },
      display: {
        name: "Second community",
        tagline: "A second DAO in the same directory - one query lists both.",
        about:
          `A smaller community with its own caps and its own operators (${secondCount} ` +
          "bounds). It exists to prove the directory: it appeared in the same single " +
          "request as Project X, with no registry and no service involved.",
        operatorsLabel: "the stewards",
        bounds: Object.fromEntries(second.spenders.map((s) => [s.ref.hash, s.tag])),
      },
    });
  } else {
    console.log("");
    console.log("=== the second community: skipped by this preset ===");
  }

  // The demo's submitted in-bounds spend pays its own fee, and the deployer's
  // key must never ship in a bundle - so the payer has to be an address the
  // deployment's recipient allow-list admits. The configuration already
  // allow-lists the venue operator's enterprise address, so that is the one
  // funded, on every deployment, devnet and preprod alike. The record names it;
  // funding is idempotent, so a re-run sends nothing.
  const payerHeld = lovelaceIn(await provider.fetchAddressUTxOs(venue.enterpriseAddress));
  if (payerHeld < PAYER_FLOOR) {
    const hash = await submit(
      "the demo payer",
      async () => {
        const builder = newTxBuilder(provider);
        builder.txOut(venue.enterpriseAddress, [
          { unit: "lovelace", quantity: PAYER_FUNDS.toString() },
        ]);
        return builder
          .changeAddress(funder.address)
          .selectUtxosFrom(await spendable())
          .complete();
      },
      [funder],
    );
    console.log(
      `payer:    funded the allow-listed operator ${short(venue.keyHash)} at ` +
        `${venue.enterpriseAddress} with ${Number(PAYER_FUNDS) / 1e6} ADA: ${short(hash)}`,
    );
  } else {
    console.log(
      `payer:    the allow-listed operator ${short(venue.keyHash)} at ` +
        `${venue.enterpriseAddress} already holds ${Number(payerHeld) / 1e6} ADA`,
    );
  }

  // --------------------------------------------------------------- the state
  //
  // Each step is independent, optional, and idempotent **by reading the chain**:
  // a re-run adopts what is already true and only does what is missing. The
  // deployments above are the expensive part, so a step that cannot land is
  // reported and skipped rather than taking the run down with it.

  const done: string[] = [];
  const adopted: string[] = [];
  const skipped: string[] = [];
  const transactions: { what: string; hash: string }[] = [];

  const step = async (
    label: string,
    already: () => Promise<boolean>,
    run: () => Promise<string>,
  ): Promise<void> => {
    console.log("");
    console.log(`=== ${label} ===`);
    try {
      if (await already()) {
        adopted.push(label);
        console.log("  already true on the chain - adopted");
        return;
      }
      const hash = await run();
      done.push(label);
      transactions.push({ what: label, hash });
    } catch (err) {
      skipped.push(`${label}: ${describeError(err).split("\n")[0]}`);
      console.log(`  SKIPPED: ${describeError(err).split("\n")[0]}`);
    }
  };

  /** The flagship wallet's UTxO, as the chain holds it right now. */
  const walletUtxoNow = async (): Promise<UTxO> => {
    // Re-read it through the transaction route: the address route's `dataHash`
    // does not match the datum it reports, and the builder refuses such a UTxO.
    // `confirmedUtxo` also drops a phantom the address route reports (a UTxO
    // whose transaction the chain has never had) instead of hanging on it.
    const utxo = await confirmedUtxo(
      provider,
      flagship.walletAddress,
      await provider.fetchAddressUTxOs(flagship.walletAddress),
      { log: console.log },
    );
    if (utxo === undefined) {
      throw new Error(`the flagship wallet is not at ${flagship.walletAddress}`);
    }
    return utxo;
  };

  /** The accumulators the flagship wallet's own datum carries. */
  const walletStateNow = async (): Promise<WalletState> =>
    walletStateOf(
      flagship.spenders,
      decodeWalletSpenders((await walletUtxoNow()).output.plutusData) ?? [],
      flagshipDao.assets,
    );

  // (a) one in-bounds spend, so the epoch reads as partly spent.
  await step(
    "a. one in-bounds spend on the flagship",
    async () => {
      const state = await walletStateNow();
      if (state.ada === 0n) return false;
      if (state.period >= (await chainNowMs(provider))) return true;
      // A later cap period resets the accumulator, but a treasury already spent
      // down to its mint coin cannot fund another move: the demo's epoch still
      // reads partly spent, and re-running the move would only go negative.
      const held = lovelaceOf(await walletUtxoNow());
      return held <= WALLET_MIN_COIN + REBALANCE;
    },
    async () => {
      // The treasury is minted at WALLET_MIN_COIN; a rebalance needs something
      // to move, and the plan's flagship holds ADA plus a test token. The
      // deposit is skipped when the treasury is already funded, so a re-run
      // never moves another 150 ADA into it.
      const held = await walletUtxoNow();
      if (lovelaceOf(held) <= WALLET_MIN_COIN) {
        const mintHash = await submit(
          "the demo token",
          () => mintTestTokenParts(provider, funder, BigInt(TOKEN_CAP) + 1_000n, fixturePolicy, TOKEN_NAME),
          [funder],
        );
        console.log(`  minted ${Number(TOKEN_CAP) + 1_000} test tokens: ${short(mintHash)}`);
        const deposit = [
          { unit: "lovelace", quantity: DEPOSIT.toString() },
          { unit: tokenUnit, quantity: "100" },
        ] satisfies Asset[];
        const depositHash = await submit(
          "the deposit",
          async () =>
            buildWith(
              provider,
              funder,
              walletDepositParts({
                script: flagship.walletScript,
                walletUtxo: held,
                datum: flagship.initialDatum,
                deposit,
              }),
              await spendable(),
            ),
          [funder],
        );
        console.log(
          `  funded the treasury (${Number(DEPOSIT) / 1e6} ADA + 100 tokens): ${short(depositHash)}`,
        );
      } else {
        console.log("  the treasury is already funded - rebalancing what it holds");
      }
      const walletUtxo = await walletUtxoNow();

      const { validFrom, validUntil } = capPeriodWindow(
        await devnetSlotConfig(provider),
        await chainNowMs(provider),
        flagship.interval,
      );
      const payout: Asset[] = [{ unit: "lovelace", quantity: REBALANCE.toString() }];
      const parts = walletSpendPartsWithReferences({
        wallet: flagship.wallet.ref,
        walletUtxo,
        settingsUtxo: flagship.config.utxo,
        datum: walletDatumFor(
          flagship.spenders,
          periodEnd(validFrom, flagship.interval),
          { ada: REBALANCE, assets: {} },
        ),
        payoutAddress: venue.enterpriseAddress,
        payoutAmount: payout,
        changeAmount: subtractAssets(walletUtxo.output.amount, payout),
        signers: operators.slice(0, FLAGSHIP_THRESHOLD).map((o) => o.keyHash),
        spenders: flagship.spenders,
        validFrom,
        validUntil,
        mode: "reference",
      });
      // The payer funds the fee, so it signs too; the operators clear the floor.
      const hash = await submit(
        "the rebalance",
        async () =>
          buildWith(
            provider,
            funder,
            [
              ...(parts as unknown[]),
              // The service-fee rate cap reads the governed terms off the settings UTxO.
              referenceInput({ utxo: flagship.settings.utxo }),
            ] as PartsInput,
            await spendable(),
          ),
        [funder, ...operators.slice(0, FLAGSHIP_THRESHOLD)],
      );
      console.log(
        `  rebalanced ${Number(REBALANCE) / 1e6} ADA inside the caps: ${short(hash)}`,
      );
      return hash;
    },
  );

  /** The fee-terms instance as the chain holds it now, and its decoded datum. */
  const settingsNow = async (): Promise<{ utxo: UTxO; datum: SettingsDatumValue }> => {
    // Same re-read as the wallet's: the datum has to come from the transaction
    // route, and a phantom the address route reports is skipped, not waited on.
    const utxo = await confirmedUtxo(
      provider,
      flagship.settings.address,
      await provider.fetchAddressUTxOs(flagship.settings.address),
      { log: console.log },
    );
    const datum = decodeSettingsDatum(utxo?.output.plutusData);
    if (utxo === undefined || datum === null) {
      throw new Error(`the fee-terms instance is not at ${flagship.settings.address}`);
    }
    return { utxo, datum };
  };

  // (b) a change queued behind the timelock.
  await step(
    "b. a change queued behind the timelock",
    async () => (await settingsNow()).datum.next !== null,
    async () => {
      const { utxo, datum } = await settingsNow();
      const terms = decodeTreasurySettings(datum.current);
      if (terms === null) {
        throw new Error(`the fee-terms datum at ${flagship.settings.address} does not decode`);
      }
      const hash = await submit(
        "the fee-rate change",
        async () =>
          buildWith(
            provider,
            funder,
            proposeParts({
              script: flagship.settings.script,
              settingsUtxo: utxo,
              // `Propose` writes `next` and keeps `current` untouched, so the
              // change is queued on top of what the chain actually holds.
              datum: {
                // The chain's own `current`, in the schema the builder wants:
                // `Propose` must leave it byte-for-byte untouched.
                current: toMeshData(datum.current),
                next: null,
                nextApply: null,
              },
              newValue: treasurySettingsData(
                terms.applyDelayMs,
                { kind: "key", hash: flagshipDao.feeBeneficiary },
                Math.max(0, terms.rateBps - 50),
              ),
              validFrom: await chainNowMs(provider),
              // The deployment set `propose_auth` to the funder's own key.
              proposeAuth: { kind: "key", hash: funder.keyHash },
              applyDelay: terms.applyDelayMs,
            }),
            await spendable(),
          ),
        [funder],
      );
      console.log(
        `  queued a fee-rate change (${terms.rateBps} -> ${Math.max(0, terms.rateBps - 50)} bps): ` +
          `${short(hash)}`,
      );
      return hash;
    },
  );

  // (c) a proposal left in `Voting`, with its vote cast.
  await step(
    "c. a proposal left in Voting",
    async () =>
      (await provider.fetchAddressUTxOs(flagship.dao.proposalAddr)).some((utxo) =>
        utxo.output.amount.some((asset) =>
          asset.unit.startsWith(flagship.dao.proposalPolicy),
        ),
      ),
    async () => {
      // The round's proposer and voter are throwaway keys with their own fees to
      // pay and stake positions to open, so the funder tops them up first.
      const proposer = await keyAccount(provider, OPERATOR_MNEMONICS[0]!);
      const voter = await keyAccount(provider, OPERATOR_MNEMONICS[1]!);
      const topUpHash = await submit(
        "the top-up",
        async () => {
          const topUpBuilder = newTxBuilder(provider);
          for (const address of [proposer.address, voter.address]) {
            topUpBuilder.txOut(address, [
              { unit: "lovelace", quantity: (15n * ADA).toString() },
            ]);
          }
          return topUpBuilder
            .changeAddress(funder.address)
            .selectUtxosFrom(await spendable())
            .complete();
        },
        [funder],
      );
      console.log(
        `  funded proposer ${short(proposer.keyHash)} and voter ${short(voter.keyHash)}: ${short(topUpHash)}`,
      );

      await fundStakeToken(provider, proposer, flagship.dao.thresholds.create);
      await fundStakeToken(provider, voter, flagship.dao.thresholds.execute);

      const open = await openProposalRound({
        provider,
        dao: flagship.dao,
        proposer,
        voter,
        // Option 0 is the executed winner: the deployment's own bounds effect.
        results: [flagship.operatorEffectHash],
        label: "flagship poll",
        accepted: async (label, payer, parts) => {
          const hash = await submit(
            label,
            async (nowMs) =>
              buildWith(
                provider,
                payer,
                await partsAt(parts, nowMs),
                payer === funder ? await spendable() : undefined,
                nowMs,
              ),
            [payer],
          );
          console.log(`  ${label}: ${short(hash)}`);
          return hash;
        },
      });
      console.log(
        `  proposal ${short(open.proposalId)} is in Voting until ` +
          `${new Date(open.votingEnd).toISOString()} ` +
          `(${open.voterInStake} staked for option ${open.votedOption})`,
      );
      return open.voteUtxo.input.txHash;
    },
  );

  // ------------------------------------------------------------- the report

  console.log("");
  console.log("=== discovery: one query at the index address ===");
  const entries = await entriesAtIndex(provider);
  console.log(`  ${entries.length} entry/entries at the index address, in one request`);
  for (const entry of [flagshipEntry, ...(secondEntry === undefined ? [] : [secondEntry])]) {
    console.log(
      `  ${short(entry.name)}  id="${entry.datum?.id ?? "?"}" decodes to ` +
        `${entry.datum === null ? entry.problem : "6 fields"}`,
    );
  }

  const minted = [flagship.mintTx, ...(second === null ? [] : [second.mintTx])];
  const anyAdopted = flagship.adopted || second?.adopted === true;
  console.log("");
  console.log("=== done ===");
  console.log(
    `  daos:           ${minted.length} (${minted.map(short).join(", ")}), preset \`${name}\`` +
      (anyAdopted ? " - adopted from the chain, not redeployed" : ""),
  );
  console.log(
    `  discoverable:   ${entries.length} entry/entries, in ONE query at ${indexAddress()}`,
  );
  console.log(`  steps landed:   ${done.length > 0 ? done.join("; ") : "(none)"}`);
  console.log(`  steps adopted:  ${adopted.length > 0 ? adopted.join("; ") : "(none)"}`);
  console.log(`  steps skipped:  ${skipped.length > 0 ? skipped.join("; ") : "(none)"}`);
  if (transactions.length > 0) {
    console.log("  transactions:");
    for (const { what, hash } of transactions) console.log(`    ${what} -> ${hash}`);
  }
  console.log("");
  console.log("  check it with:  just demo-check");
  console.log(
    ON_DEVNET
      ? `  open the UI:    http://localhost:5173/dao/${flagshipEntry.name}`
      : `  the UI's path:  /dao/${flagshipEntry.name}`,
  );
}

main().catch((err: unknown) => {
  console.error(`\ndemo boot failed: ${describeError(err)}`);
  process.exitCode = 1;
});
