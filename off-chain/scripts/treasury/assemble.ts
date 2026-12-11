/**
 * Group 2 - assemble the treasury wallet and prove its bounds on a local Yaci
 * devnet.
 *
 * What gets assembled, and why:
 *   - the base M-of-N floor is read from a settings UTxO (the wallet's
 *     `WalletConfig`), consumed as a reference input on every spend;
 *   - our `TreasurySettings` instance holds the governed service-fee terms and
 *     the apply delay, and is read the same way by the fee-rate cap;
 *   - the spending bounds (recipient allow-list, asset allow-list, ADA epoch
 *     cap, per-asset epoch cap, service-fee rate cap, transaction-fee cap) are
 *     per-instance parameters of delegated restriction (`spenders`) scripts.
 *
 * Every bound sits on **one** wallet and every script witness is a **reference
 * script**: the bounds are published as reference-script UTxOs in one deploy
 * transaction (the wallet's own script rides along in its mint transaction), and
 * every spend reads them from there instead of inlining them. A wallet invokes
 * *all* of its spenders on every spend, so inlining costs
 * one full script witness per bound and blows the ledger's 16384-byte
 * transaction limit after about two bounds - which is why this script used to
 * assemble one wallet per bound-set. The reference-script form carries no script
 * bytes in the transaction at all, so a wallet can carry every bound at once;
 * the run prints both sizes to show the difference.
 *
 * Every bound is proven with a real transaction: an in-bounds spend is
 * accepted, and one spend per bound is driven out of bounds and rejected by the
 * ledger.
 *
 * Run against a live devnet (`just -f devnet/Justfile dev`):
 *   npx tsx scripts/treasury/assemble.ts
 */
import { pathToFileURL } from "node:url";

import {
  type AccountInfo,
  applyParamsToScript,
  type Asset,
  certificate,
  customNetwork,
  type Data,
  deserializeAddress,
  guard,
  mConStr0,
  mint,
  output,
  type PartsInput,
  type PlutusScript,
  referenceInput,
  resolveScriptHash,
  serializePlutusScript,
  type SlotConfig,
  spend,
  stringToHex,
  TxBuilder,
  type UTxO,
  unixTimeToEnclosingSlot,
  validity,
  withdrawal,
} from "@meshsdk/core";
import {
  applyParts,
  assetAllowListScript,
  authorizationParts,
  type Credential,
  credentialToData,
  feeCapScript,
  fullRecipientAllowListScript,
  launchParts,
  lovelaceSpendingPeriodLimitScript,
  outputRefToData,
  proposeParts,
  proposalTiming,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
  type SettingsDatum,
  smartWalletScript,
  smartWalletScriptAddress,
  spendingPeriodStateToData,
  walletConfigToData,
  walletDatumToData,
  walletDepositParts,
  walletSpendRedeemer,
  type WalletDatum,
} from "@contracts-library/meshjs";
import {
  asDate,
  delegationEffect,
  fundStakeToken,
  launchDao,
  registerScriptCredential,
  rewardAddressOf,
  runPollRound,
  scriptCred,
  stakeRegistrationPart,
  treasuryStakeScript,
  useValidator,
  waitUntilChainTimeMs,
  zeroWithdrawal,
} from "../lib/dao-round.js";
import { bundledBlueprint, findValidator } from "../../src/contract.js";
import {
  type Account,
  buildWith,
  chainNowMs,
  devnetSlotConfig,
  fundedAccount,
  makeProvider,
  NETWORK_ID,
  scriptOutputOf,
  signAndSubmit,
  waitForTx,
  type YaciProvider,
} from "../lib/devnet.js";
import {
  Checks,
  counts,
  describeError,
  printReport,
  type Report,
} from "../lib/checks.js";
import { ALWAYS_TRUE, mintTestToken } from "../lib/fixtures.js";
import {
  attributeRefusal,
  firstLine,
  type RefusalExpectation,
} from "../lib/refusal.js";

const ADA = 1_000_000n;
const WALLET_TOKEN_NAME = stringToHex("treasury");
const USDCX_NAME = stringToHex("USDCx");
const TOKEN_NAME = stringToHex("TOK");
/**
 * The community's ADA epoch cap, in lovelace. It has to clear the flow's spends
 * with room to spare: a charge asserted against the 5% rate cannot sit on its
 * bound unless the ADA that moved is 20x the charge, and the smallest fee the
 * ledger accepts at all is one output's min-UTxO (~849_070 lovelace) - so an
 * exact-bound charge moves ~18 ADA on its own.
 */
const ADA_CAP = 60n * ADA;
/** The community's per-epoch cap on the USDCx position. */
const USDCX_CAP = 1_000;
/** The service-fee rate the community set, in basis points (5%). */
const FEE_RATE_BPS = 500;
/** The floor our settings predicate enforces (1 hour, in ms). */
const APPLY_DELAY = 3_600_000;
/** The M-of-N floor the wallet config carries. */
const THRESHOLD = 2;
/**
 * The delay the governed wallet config declares. The library `settings`
 * instance carries its own floor only as a deployment parameter, so this is
 * short enough to apply inside one devnet run; a real deployment would declare
 * hours or days.
 */
const CONFIG_APPLY_DELAY = 5_000;
/** The wallet's per-transaction fee cap, in lovelace. */
const TX_FEE_CAP = 5_000_000n;
/** The deposit that funds the wallet: ADA, stablecoin and a spare token. */
const FUNDING: Asset[] = [
  { unit: "lovelace", quantity: (100n * ADA).toString() },
  { unit: "USDCX", quantity: "5000" },
  { unit: "TOK", quantity: "100" },
];
/** The ledger's maximum transaction size in bytes - the number to beat. */
const MAX_TX_BYTES = 16_384;
/**
 * Lovelace carried by every published reference-script UTxO. Comfortably above
 * the minimum for a several-KB script (the script bytes count towards it).
 */
const REF_SCRIPT_COIN = "50000000";
/** Lovelace the wallet's own UTxO carries at mint: its datum lists every bound. */
const WALLET_MIN_COIN = 5_000_000n;
/** The devnet's `keyDeposit` protocol parameter, stated on the stake certificate. */
const KEY_DEPOSIT = 2_000_000n;
/** Label of the wallet's continuation output, which the redeemers point at. */
const WALLET_OUTPUT = "wallet";

// --------------------------------------------------------------- asset helpers

/** `amount` with `subtract`'s quantities (summed per unit) removed. */
function subtractAssets(amount: Asset[], subtract: Asset[]): Asset[] {
  return amount.map((a) => {
    const total = subtract
      .filter((x) => x.unit === a.unit)
      .reduce((acc, x) => acc + BigInt(x.quantity), 0n);
    return {
      unit: a.unit,
      quantity: (BigInt(a.quantity) - total).toString(),
    };
  });
}

// ------------------------------------------------------------------- math

/** The end of the `[start, end)` period containing `time`. */
function periodEnd(time: number, interval: number): number {
  return (Math.floor(time / interval) + 1) * interval;
}

/** POSIX ms at `slot`. */
function startMs(cfg: SlotConfig, slot: number): number {
  return cfg.zeroTime + (slot - cfg.zeroSlot) * cfg.slotLength;
}

/** `txHash#outputIndex`, the key the builder names an input by. */
function outRefKey(utxo: UTxO): string {
  return `${utxo.input.txHash.toLowerCase()}#${utxo.input.outputIndex}`;
}

/**
 * MeshJS's `complete()` runs input selection, and the CSDK selector builds a
 * provisional change output at this fixed placeholder, evaluating the scripts
 * against that skeleton before the change address is rewritten to the payer's
 * real one. A strict recipient allow-list therefore has to authorise it, even
 * though the built transaction never pays it.
 */
const FEE_ESTIMATION_CHANGE_ADDRESS =
  "addr_test1qqydn46r6mhge0kfpqmt36m6q43knzsd9ga32n96m89px3nuzcjqw982pcftgx53fu5527z2cj2tkx2h8ux2vxsg475qypp3m9";

/** Where a payer-funded transaction emits outputs: its change, its UTxOs, the placeholder. */
async function payerAddresses(payer: Account): Promise<string[]> {
  const utxos = await payer.wallet.getUtxos();
  return [
    ...new Set([
      payer.address,
      ...utxos.map((u) => u.output.address),
      FEE_ESTIMATION_CHANGE_ADDRESS,
    ]),
  ];
}

// ------------------------------------------------------- reference scripts

/** A script published as a reference-script UTxO, with what MeshJS needs to read it back. */
interface RefScript {
  script: PlutusScript;
  hash: string;
  utxo: UTxO;
}

/**
 * MeshJS's reference form of a script. The UTxO is passed whole, so MeshJS reads
 * the script back from it (`utxo.scriptRef`) and cross-checks the version and
 * hash we state, failing loudly on any mismatch.
 */
function refSource(ref: RefScript) {
  return { reference: ref.utxo, version: ref.script.version, scriptHash: ref.hash };
}

/**
 * Publish every script as a reference-script UTxO, one output each, in a single
 * transaction. `keepUnspent` holds out refs the payer must not spend (the
 * wallet's one-shot seed, which the mint needs later).
 */
async function publishRefScripts(
  ctx: Context,
  scripts: { tag: string; script: PlutusScript }[],
  keepUnspent: string[] = [],
): Promise<RefScript[]> {
  const parts: PartsInput = scripts.map(({ tag, script }) =>
    output({
      label: tag,
      address: ctx.admin.address,
      value: [{ unit: "lovelace", quantity: REF_SCRIPT_COIN }],
      scriptRef: script,
    }),
  );
  const spendable = (await ctx.admin.wallet.getUtxos()).filter(
    (u) => !keepUnspent.includes(outRefKey(u)),
  );
  const tx = await buildWith(ctx.provider, ctx.admin, parts, spendable);
  const hash = await signAndSubmit(ctx.admin, tx);
  await waitForTx(ctx.provider, hash);

  const published = await ctx.provider.fetchUTxOs(hash);
  let total = 0;
  const refs = scripts.map(({ tag, script }) => {
    const scriptHash = resolveScriptHash(script.code, script.version);
    const utxo = published.find(
      (u) => u.output.scriptHash?.toLowerCase() === scriptHash,
    );
    if (!utxo)
      throw new Error(`no published reference script "${tag}" (${scriptHash}) in ${hash}`);
    const bytes = (utxo.output.scriptRef?.length ?? 0) / 2;
    total += bytes;
    console.log(
      `  published "${tag}" - ${bytes} bytes at ${outRefKey(utxo)}`,
    );
    return { script, hash: scriptHash, utxo };
  });
  console.log(`  (${refs.length} reference scripts, ${total} bytes, in ${hash.slice(0, 16)}...)`);
  return refs;
}

// ---------------------------------------------------------------- the wallet

/** One spending bound, before its script is published. */
interface Bound {
  /** Name used in logs, and the label of the UTxO that publishes it. */
  tag: string;
  script: PlutusScript;
  /** The datum entry this bound stores once `spent` has moved in `period`. */
  next(period: number, spent: { ada: bigint; usdcx: bigint }): Data;
}

interface Spender extends Bound {
  ref: RefScript;
}

/** The accumulators the stateful bounds carry in the wallet datum. */
interface WalletState {
  /** End (POSIX ms) of the period the accumulators are charged to; 0 = never spent. */
  period: number;
  /** Lovelace moved in `period` (the ADA epoch cap). */
  ada: bigint;
  /** USDCx moved in `period` (the per-asset epoch cap). */
  usdcx: bigint;
}

interface Wallet {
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
function walletDatumFor(
  spenders: Spender[],
  period: number,
  state: { ada: bigint; usdcx: bigint },
): WalletDatum {
  return {
    spenders: spenders.map((s) => ({
      scriptHash: s.ref.hash,
      data: s.next(period, state),
    })),
    depositors: [],
  };
}

/**
 * Mirror of the library's `walletMintParts`, with two differences:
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
 *    whose stake is the DAO's to move (see `scripts/treasury/staking.ts` and
 *    `on-chain/lib/treasury/stake.ak`). The mint rule checks only the payment
 *    credential, and every later path keeps the input's address.
 */
function walletMintPartsWithReferences(p: {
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
}): PartsInput {
  const policyId = resolveScriptHash(p.script.code, p.script.version);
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
 */
function walletSpendPartsWithReferences(p: {
  wallet: RefScript;
  walletUtxo: UTxO;
  settingsUtxo: UTxO;
  datum: WalletDatum;
  payoutAddress: string;
  payoutAmount: Asset[];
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
    output({ address: p.payoutAddress, value: p.payoutAmount }),
    output({
      label: WALLET_OUTPUT,
      address: p.walletUtxo.output.address,
      value: p.changeAmount,
      datum: { type: "inline", data: walletDatumToData(p.datum) },
    }),
  ] as PartsInput;
}

// ------------------------------------------------------------------ the script

type ScriptMode = "reference" | "inline";

interface Context {
  provider: YaciProvider;
  admin: Account;
  members: Account[];
  venue: Account;
  service: Account;
  stranger: Account;
  slotConfig: SlotConfig;
  interval: number;
  config: { policy: string; utxo: UTxO };
  settings: { policy: string; utxo: UTxO };
  fixturePolicy: string;
  usdcx: string;
  token: string;
}

/** Our `TreasurySettings` datum: `{ apply_delay, fee: { beneficiary, rate_bps } }`. */
function treasurySettingsData(
  applyDelay: number,
  beneficiary: Credential,
  rateBps: number,
): Data {
  return mConStr0([applyDelay, mConStr0([credentialToData(beneficiary), rateBps])]);
}

function script(code: string): PlutusScript {
  return { code, version: "V3" };
}

/** Sign with several accounts (partial signatures) and submit. */
async function submitSigned(accounts: Account[], tx: string): Promise<string> {
  let signed = tx;
  for (const account of accounts) {
    signed = await account.wallet.signTx(signed, true);
  }
  return accounts[0].wallet.submitTx(signed);
}

/** An extra plain output, e.g. the service fee paid alongside the payout. */
function outputPart(address: string, lovelace: bigint): PartsInput {
  return {
    kind: "output",
    output: {
      address,
      amount: { coin: lovelace.toString(), multiasset: {} },
    },
    label: "service-fee",
  } as unknown as PartsInput;
}

export async function runAssemble(): Promise<Report> {
  const checks = new Checks();
  try {
    const provider = makeProvider();
  console.log(`Connecting to the devnet ...`);
  const admin = await fundedAccount(provider);
  const memberA = await fundedAccount(provider, [2_000]);
  const memberB = await fundedAccount(provider, [2_000]);
  const venue = await fundedAccount(provider, [2_000]);
  const service = await fundedAccount(provider, [2_000]);
  /** An account that appears nowhere on any allow-list. */
  const stranger = await fundedAccount(provider, [2_000]);
  // A fresh funder for the wallet: it mints the test assets the deposit takes.
  const funder = await fundedAccount(provider);

  const slotConfig = await devnetSlotConfig();
  // A fixed period grid aligned with slots, so the period containing a
  // transaction's validity range is unambiguous.
  const interval = Math.round(1_000_000 * slotConfig.slotLength);

  // The M-of-N floor: two members, threshold two.
  const members = [memberA, memberB];

  // A test stablecoin and a second token that is deliberately absent from the
  // asset allow-list. Both live under the always-true fixture policy.
  const fixturePolicy = resolveScriptHash(ALWAYS_TRUE.cbor, "V3");
  const USDCX = fixturePolicy + USDCX_NAME;
  const TOKEN = fixturePolicy + TOKEN_NAME;
  console.log(`Test assets live under ${fixturePolicy}`);

  const adminCred: Credential = { kind: "key", hash: admin.keyHash };
  /** A third operator: the DAO vote below rotates `memberB` out for it. */
  const operatorC = await fundedAccount(provider, [2_000]);
  /** The two voters of the operator poll below, staked with the DAO's token. */
  const proposer = await fundedAccount(provider, [10_000, 10_000]);
  const voter = await fundedAccount(provider, [10_000, 10_000]);

  /** Build, sign with the payer, submit and wait; the ledger must accept it. */
  async function accepted(
    label: string,
    payer: Account,
    parts: PartsInput,
  ): Promise<string> {
    let hash: string;
    try {
      const tx = await buildWith(provider, payer, parts);
      hash = await signAndSubmit(payer, tx);
      await waitForTx(provider, hash);
    } catch (err) {
      checks.fail(label, `expected ACCEPTED, got: ${firstLine(err)}`);
      throw err;
    }
    checks.pass(label, `accepted (${hash.slice(0, 16)}...)`);
    return hash;
  }

  checks.scenario("the DAO the treasury answers to");
  // ----- the DAO -----------------------------------------------------------
  //
  // The treasury's stake credential is a script that pins the proposal
  // validator's hash and a fixed delegation effect, so the DAO is part of the
  // deployment: without it the wallet's stake half could never be delegated.
  // This flow only deploys it (its own checks below use it for the operator
  // vote); `staking.ts` runs the poll that actually delegates the credential.
  const dao = await launchDao({ provider, payer: admin, accepted });
  const delegation = delegationEffect(dao.proposalPolicy);
  const delegationHash = resolveScriptHash(delegation.code, delegation.version);
  const delegationRegistered = await registerScriptCredential(
    provider,
    admin,
    delegationHash,
  );
  console.log(
    `  DAO settings at ${dao.settingsAddr}; delegation effect ` +
      `${delegationHash} (withdraw account registered: ${delegationRegistered})`,
  );

  checks.scenario("the wallet config, and the operator set a vote installs");
  // ----- the wallet config, governed by the DAO ----------------------------
  //
  // Two operator sets: the live one, which the wallet's M-of-N floor reads
  // until the vote below lands, and the one the effect is pinned to. The config
  // instance's `propose_auth` is the effect's hash, so no key can write a new
  // operator set - and the effect only runs inside a closed poll whose value
  // binding is the set the community voted for.
  const liveOperators = [memberA.keyHash, memberB.keyHash];
  const votedOperators = [memberA.keyHash, operatorC.keyHash];
  const operatorEffect = useValidator("treasury_bounds_effect.withdraw", [
    dao.proposalPolicy,
    SETTINGS_TOKEN_NAME,
    walletConfigToData({ members: votedOperators, threshold: THRESHOLD }),
  ]);
  const operatorEffectHash = resolveScriptHash(
    operatorEffect.code,
    operatorEffect.version,
  );
  const operatorRegistered = await registerScriptCredential(
    provider,
    admin,
    operatorEffectHash,
  );

  const configSeed = (await admin.wallet.getUtxos())[0];
  const config = settingsScript({
    seedUtxo: configSeed.input,
    proposeAuth: scriptCred(operatorEffectHash),
    applyAuth: adminCred,
    applyDelay: CONFIG_APPLY_DELAY,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const configAddr = settingsScriptAddress(config, NETWORK_ID);
  const configPolicy = resolveScriptHash(config.code, config.version);
  const configDatum: SettingsDatum = {
    current: walletConfigToData({ members: liveOperators, threshold: THRESHOLD }),
    next: null,
    nextApply: null,
  };
  const configHash = await accepted(
    `launch the wallet's M-of-N config (${liveOperators.length} members, threshold ${THRESHOLD}), ` +
      `proposable only by ${operatorEffectHash.slice(0, 12)}... ` +
      `(its withdraw account registered: ${operatorRegistered})`,
    admin,
    launchParts({
      script: config,
      seedUtxo: configSeed,
      datum: configDatum,
      applyAuth: adminCred,
      // The `Propose` continuation carries the same lovelace with a larger
      // datum (`next = Some(...)`), and it must clear the larger min-UTxO -
      // otherwise the change could never be queued at all.
      minUtxoLovelace: 3_000_000n,
      networkId: NETWORK_ID,
    }),
  );
  const configUtxo = await scriptOutputOf(provider, configHash, configAddr);
  console.log(`Wallet config (M-of-N, governed) at ${configAddr}`);

  checks.scenario("our TreasurySettings instance - the fee terms");
  // ----- our TreasurySettings instance (the fee terms) --------------------

  const treasurySeed = (await admin.wallet.getUtxos())[0];
  const treasurySettings = script(
    applyParamsToScript(
      findValidator(bundledBlueprint, "treasury_settings.spend"),
      [
        outputRefToData(treasurySeed.input),
        credentialToData(adminCred),
        credentialToData(adminCred),
        SETTINGS_TOKEN_NAME,
      ],
      "Mesh",
    ),
  );
  const treasuryAddr = settingsScriptAddress(treasurySettings, NETWORK_ID);
  const treasuryPolicy = resolveScriptHash(
    treasurySettings.code,
    treasurySettings.version,
  );
  const treasuryTx = await buildWith(
    provider,
    admin,
    launchParts({
      script: treasurySettings,
      seedUtxo: treasurySeed,
      datum: {
        current: treasurySettingsData(
          APPLY_DELAY,
          { kind: "key", hash: service.keyHash },
          FEE_RATE_BPS,
        ),
        next: null,
        nextApply: null,
      },
      applyAuth: adminCred,
      networkId: NETWORK_ID,
    }),
  );
  const treasuryHash = await signAndSubmit(admin, treasuryTx);
  await waitForTx(provider, treasuryHash);
  const treasuryUtxo = await scriptOutputOf(
    provider,
    treasuryHash,
    treasuryAddr,
  );
  console.log(`TreasurySettings (fee terms) at ${treasuryAddr}`);

  const ctx: Context = {
    provider,
    admin,
    members,
    venue,
    service,
    stranger,
    slotConfig,
    interval,
    config: { policy: configPolicy, utxo: configUtxo },
    settings: { policy: treasuryPolicy, utxo: treasuryUtxo },
    fixturePolicy,
    usdcx: USDCX,
    token: TOKEN,
  };

  checks.scenario("the one wallet, and the bounds it must carry");
  // ----- the one wallet, and the bounds it must carry ---------------------

  // The wallet's one-shot seed UTxO: it must stay unspent until the mint, so
  // the publish transaction below is built from the admin's other UTxOs.
  const seed = (await admin.wallet.getUtxos())[0];
  const walletScript = smartWalletScript({
    seedUtxo: seed.input,
    settingsPolicy: configPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: WALLET_TOKEN_NAME,
    admin: adminCred,
  });
  const walletHash = resolveScriptHash(walletScript.code, walletScript.version);
  const walletCred: Credential = { kind: "script", hash: walletHash };
  /**
   * The wallet's **stake half**: the treasury stake credential, whose
   * parameters pin the wallet's payment script, the wallet NFT, the proposal
   * validator and the fixed delegation effect. Deploy order is linear - the
   * effect pins only the proposal policy, the credential pins the effect's
   * hash and the wallet's, and the wallet's parameters never mention the
   * credential - so there is no hash cycle.
   */
  const stakeCredential = treasuryStakeScript({
    treasuryPaymentHash: walletHash,
    walletTokenName: WALLET_TOKEN_NAME,
    proposalPolicy: dao.proposalPolicy,
    delegationEffect: delegationHash,
  });
  const stakeHash = resolveScriptHash(
    stakeCredential.code,
    stakeCredential.version,
  );
  /**
   * The address the treasury is minted at: payment = the wallet script, stake =
   * the stake credential. The library's `smartWalletScriptAddress` would put the
   * wallet at an enterprise address instead - no stake credential, no
   * delegation, no rewards - which is what `staking.ts` pins.
   */
  const walletAddress = serializePlutusScript(
    walletScript,
    stakeHash,
    NETWORK_ID,
  ).address;
  const libraryAddress = smartWalletScriptAddress(walletScript, NETWORK_ID);

  const allowedPayer = await payerAddresses(admin);
  const bounds: Bound[] = [
    {
      tag: "recipient allow-list",
      script: fullRecipientAllowListScript({
        wallet: walletCred,
        walletTokenName: WALLET_TOKEN_NAME,
        // The approved destinations, plus everything a payer-funded
        // transaction emits to (see `payerAddresses`).
        allowed: [
          ...allowedPayer,
          venue.enterpriseAddress,
          service.enterpriseAddress,
        ],
      }),
      next: () => 0,
    },
    {
      tag: "ADA epoch cap",
      script: lovelaceSpendingPeriodLimitScript({
        wallet: walletCred,
        walletTokenName: WALLET_TOKEN_NAME,
        interval,
        maxSpend: Number(ADA_CAP),
      }),
      next: (period, spent) =>
        spendingPeriodStateToData({ period, accSpend: Number(spent.ada) }),
    },
    {
      tag: "asset allow-list",
      script: assetAllowListScript({
        wallet: walletCred,
        walletTokenName: WALLET_TOKEN_NAME,
        allowed: [[fixturePolicy, [USDCX_NAME]]],
      }),
      next: () => 0,
    },
    {
      tag: "per-asset epoch cap",
      script: script(
        applyParamsToScript(
          findValidator(bundledBlueprint, "asset_period_limit.withdraw"),
          [
            credentialToData(walletCred),
            WALLET_TOKEN_NAME,
            interval,
            fixturePolicy,
            USDCX_NAME,
            USDCX_CAP,
          ],
          "Mesh",
        ),
      ),
      next: (period, spent) => mConStr0([period, Number(spent.usdcx)]),
    },
    {
      tag: "service-fee rate cap",
      script: script(
        applyParamsToScript(
          findValidator(bundledBlueprint, "treasury_fee_cap.withdraw"),
          [
            credentialToData(walletCred),
            WALLET_TOKEN_NAME,
            treasuryPolicy,
            SETTINGS_TOKEN_NAME,
          ],
          "Mesh",
        ),
      ),
      next: () => 0,
    },
    {
      tag: "transaction-fee cap",
      script: feeCapScript({
        wallet: walletCred,
        walletTokenName: WALLET_TOKEN_NAME,
        // Chosen with headroom over the wallet's real spend fees: a cap below
        // them would block every spend (see `fee_cap_logic.ak`).
        maxFee: Number(TX_FEE_CAP),
      }),
      next: () => 0,
    },
  ];

  checks.scenario("publish every bound as a reference script, in one transaction");
  // ----- publish every bound as a reference script, in one transaction -----

  console.log(`\nPublishing ${bounds.length} reference scripts ...`);
  const refs = await publishRefScripts(ctx, bounds, [outRefKey(seed)]);
  const spenders: Spender[] = bounds.map((b, i) => ({ ...b, ref: refs[i] }));

  /** What a refusal must name to prove the bound tagged `tag` fired. */
  const boundRefusal = (tag: string): RefusalExpectation => {
    const spender = spenders.find((s) => s.tag === tag);
    if (!spender) {
      throw new Error(
        `no bound "${tag}" among ${spenders.map((s) => s.tag).join(", ")}`,
      );
    }
    // The evaluator's part label for a bound's withdraw-0 is the label we gave
    // it, so a rejection also names the bound, not just its script hash.
    return { hash: spender.ref.hash, purpose: `withdrawal "${tag}"` };
  };

  checks.scenario("mint the wallet, registering every bound by reference");
  // ----- mint the wallet, registering every bound by reference -------------

  console.log(`\nMinting the wallet with ${spenders.length} bounds ...`);
  const initialDatum = walletDatumFor(spenders, 0, { ada: 0n, usdcx: 0n });
  const mintParts = walletMintPartsWithReferences({
    script: walletScript,
    walletTokenName: WALLET_TOKEN_NAME,
    seedUtxo: seed,
    datum: initialDatum,
    admin: adminCred,
    spenders: spenders.map((s) => s.ref),
    refAddress: admin.address,
    walletAddress,
  });
  const mintTx = await buildWith(provider, admin, mintParts);
  const mintHash = await signAndSubmit(admin, mintTx);
  await waitForTx(provider, mintHash);
  const minted = await scriptOutputOf(provider, mintHash, walletAddress);
  const mintedAt = deserializeAddress(minted.output.address);
  checks.scenario("the treasury's address: base, not enterprise");
  checks.record(
    "the treasury is minted at a base address: payment = the wallet script, stake = the treasury stake credential",
    minted.output.address === walletAddress &&
      mintedAt.scriptHash === walletHash &&
      mintedAt.stakeCredentialHash === stakeHash,
    `wallet UTxO ${outRefKey(minted)} at ${minted.output.address}; ` +
      `payment = Script(${mintedAt.scriptHash?.slice(0, 12)}...), ` +
      `stake = Script(${stakeHash.slice(0, 12)}...) ` +
      `(the treasury stake credential - registered and delegated in ` +
      `scripts/treasury/staking.ts); the library builder would instead give ` +
      `${libraryAddress} (stake credential: ${deserializeAddress(libraryAddress).stakeCredentialHash || "(none)"}), ` +
      `whose ada can never be delegated`,
  );
  console.log(
    `  mint ${mintTx.length / 2} bytes - wallet NFT at ${walletAddress}`,
  );

  // The wallet's own script is published in the mint transaction (it cannot
  // witness a script published in the same one).
  const walletRefUtxo = (await provider.fetchUTxOs(mintHash)).find(
    (u) => u.output.scriptHash?.toLowerCase() === walletHash,
  );
  if (!walletRefUtxo)
    throw new Error(`no published wallet script in ${mintHash}`);
  console.log(
    `  wallet script published - ${(walletRefUtxo.output.scriptRef?.length ?? 0) / 2} bytes`,
  );

  const wallet: Wallet = {
    ref: { script: walletScript, hash: walletHash, utxo: walletRefUtxo },
    address: walletAddress,
    spenders,
    utxo: minted,
    state: { period: 0, ada: 0n, usdcx: 0n },
  };

  checks.scenario("fund it");
  // ----- fund it ----------------------------------------------------------

  const funding = FUNDING.map((a) =>
    a.unit === "USDCX"
      ? { ...a, unit: ctx.usdcx }
      : a.unit === "TOK"
        ? { ...a, unit: ctx.token }
        : a,
  );
  for (const asset of funding) {
    if (asset.unit === "lovelace") continue;
    await mintTestToken(
      provider,
      funder,
      BigInt(asset.quantity),
      ctx.fixturePolicy,
      asset.unit.slice(56),
    );
  }
  const depositHash = await signAndSubmit(
    funder,
    await buildWith(
      provider,
      funder,
      walletDepositParts({
        script: walletScript,
        walletUtxo: wallet.utxo,
        datum: initialDatum,
        deposit: funding,
      }),
    ),
  );
  await waitForTx(provider, depositHash);
  wallet.utxo = await scriptOutputOf(provider, depositHash, walletAddress);
  console.log(
    `  deposit at ${outRefKey(wallet.utxo)} (${funding.map((a) => `${a.quantity} ${a.unit.slice(0, 8)}`).join(", ")})`,
  );

  checks.scenario("the bounds, each proven with a real transaction");
  // ----- the bounds, each proven with a real transaction ------------------

  console.log(`\nAll bounds on one wallet @ ${wallet.address}`);

  // The M-of-N floor is the wallet's own spend logic, so both floor checks
  // must be refused by the wallet script (not by a bound's withdraw-0).
  const walletRefusal: RefusalExpectation = { hash: walletHash, purpose: "spend" };

  await expectRejected(
    checks,
    "an unapproved recipient",
    boundRefusal("recipient allow-list"),
    () => planSpend(ctx, wallet, { to: stranger.enterpriseAddress, ada: 2n * ADA }),
  );
  await expectRejected(
    checks,
    "above the ADA epoch cap",
    boundRefusal("ADA epoch cap"),
    () => planSpend(ctx, wallet, { to: venue.enterpriseAddress, ada: ADA_CAP + 5n * ADA }),
  );
  await expectRejected(
    checks,
    "an asset outside the allow-list",
    boundRefusal("asset allow-list"),
    () =>
      planSpend(ctx, wallet, {
        to: venue.enterpriseAddress,
        ada: 2n * ADA,
        token: 5n,
      }),
  );
  await expectRejected(
    checks,
    "above the per-asset epoch cap",
    boundRefusal("per-asset epoch cap"),
    () =>
      planSpend(ctx, wallet, {
        to: venue.enterpriseAddress,
        ada: 5n * ADA,
        usdcx: BigInt(USDCX_CAP + 500),
      }),
  );
  await expectRejected(
    checks,
    "a service fee above the community rate",
    boundRefusal("service-fee rate cap"),
    () =>
      planSpend(ctx, wallet, {
        to: service.enterpriseAddress,
        ada: 2n * ADA,
        serviceFee: ADA,
      }),
  );
  // The fee is declared in the body: the ledger puts no upper bound on it, and
  // a real fee above 5 ADA cannot fit in 16384 bytes, so this is the only way
  // to drive the cap out of band with a spendable transaction.
  await expectRejected(
    checks,
    "a transaction fee above the cap",
    boundRefusal("transaction-fee cap"),
    () =>
      planSpend(ctx, wallet, {
        to: venue.enterpriseAddress,
        ada: 2n * ADA,
        declaredFee: TX_FEE_CAP + 1n,
      }),
  );
  await expectRejected(
    checks,
    "below the M-of-N floor (one signature)",
    walletRefusal,
    () =>
      planSpend(ctx, wallet, {
        to: venue.enterpriseAddress,
        ada: 2n * ADA,
        signers: [memberA.keyHash],
      }),
  );
  // A settings UTxO that is not this wallet's config cannot supply the floor:
  // the wallet script fails to read its `WalletConfig` out of it.
  await expectRejected(
    checks,
    "a foreign settings UTxO for the M-of-N floor",
    walletRefusal,
    () =>
      planSpend(ctx, wallet, {
        to: venue.enterpriseAddress,
        ada: 2n * ADA,
        settingsUtxo: ctx.settings.utxo,
      }),
  );

  // What the reference form saves: the same all-bounds spend with every
  // witness inlined - the shape the ledger refuses past a couple of bounds.
  const inBounds = { to: venue.enterpriseAddress, ada: 15n * ADA, usdcx: 400n };
  const inlined = await measureInlined(ctx, wallet, inBounds);
  console.log(`  inlined form: ${inlined}`);

  const first = await planSpend(ctx, wallet, inBounds);
  await expectAccepted(
    checks,
    ctx,
    wallet,
    "an in-bounds spend (allow-listed, under both epoch caps)",
    first,
  );
  const second = await planSpend(ctx, wallet, {
    to: venue.enterpriseAddress,
    ada: 20n * ADA,
    serviceFee: ADA,
    usdcx: 200n,
  });
  await expectAccepted(
    checks,
    ctx,
    wallet,
    "a payout with a service fee inside the community rate",
    second,
  );

  // ----- one charge, asserted against the governed rate applied to what moved
  //
  // The on-chain rule is `charge * 10_000 <= rate_bps * moved`, where `moved`
  // is the wallet's net ADA outflow and `charge` is everything the beneficiary
  // receives. The two checks below are that arithmetic exactly: a charge that
  // IS the bound is admitted, one lovelace above it is refused.
  //
  // The charge is the primitive here, because the ledger floors it - an output
  // below its own min-UTxO (849_070 lovelace on this devnet) cannot exist - and
  // the payout follows from wanting the charge exactly on the bound:
  // `charge = rate_bps * (payout + charge) / 10_000`, i.e. `payout = charge *
  // (10_000 - rate_bps) / rate_bps`. With the community's 5% that is 900_000
  // charged against 17_100_000 moved, so `moved` is 18 ADA and the bound is
  // 900_000 exactly.
  checks.scenario("a charge, asserted against the governed rate applied to what moved");
  const rateCharge = 900_000n;
  const ratePayout =
    (rateCharge * (10_000n - BigInt(FEE_RATE_BPS))) / BigInt(FEE_RATE_BPS);
  const rateMoved = ratePayout + rateCharge;
  // The refusal is built first, while the period's accumulated ADA is 36 of
  // 60: the identical movement then still fits under the epoch cap, so the only
  // bound that can refuse the transaction is the rate cap itself. Built after
  // the accepted spend below, the ADA cap would be the one to fail first and the
  // check would prove nothing about the rate.
  await expectRejected(
    checks,
    `one lovelace above the governed rate of what moved (${rateCharge + 1n} charged ` +
      `against the same ${rateMoved} moved; the rate admits ` +
      `${(BigInt(FEE_RATE_BPS) * (rateMoved + 1n)) / 10_000n})`,
    boundRefusal("service-fee rate cap"),
    () =>
      planSpend(ctx, wallet, {
        to: venue.enterpriseAddress,
        ada: ratePayout,
        serviceFee: rateCharge + 1n,
      }),
  );
  const atBound = await planSpend(ctx, wallet, {
    to: venue.enterpriseAddress,
    ada: ratePayout,
    serviceFee: rateCharge,
  });
  await expectAccepted(
    checks,
    ctx,
    wallet,
    `a charge that IS the governed rate of what moved (${rateCharge} = ` +
      `${FEE_RATE_BPS} bps x ${rateMoved} moved; bound ` +
      `${(BigInt(FEE_RATE_BPS) * rateMoved) / 10_000n})`,
    atBound,
  );
  // A third spend in the same period: it is in bounds only because the epoch
  // caps accumulate, so it proves the stateful bounds carry over between spends
  // (the one-wallet-per-bound-set flow never had two accepted spends to charge).
  const third = await planSpend(ctx, wallet, {
    to: venue.enterpriseAddress,
    ada: 2n * ADA,
    usdcx: 100n,
  });
  await expectAccepted(
    checks,
    ctx,
    wallet,
    "a further in-bounds spend (both epoch caps accumulate)",
    third,
  );
  // And now the accumulated total is what bites: this spend is under the ADA cap
  // on its own, but not on top of the three already charged this period.
  await expectRejected(
    checks,
    "above the ADA epoch cap once earlier spends are charged",
    boundRefusal("ADA epoch cap"),
    () => planSpend(ctx, wallet, { to: venue.enterpriseAddress, ada: 5n * ADA }),
  );

  // ----- the treasury's stake credential ----------------------------------
  //
  // The address half is asserted where the wallet is minted; these are the
  // stake half's two devnet-assertable facts. Registration is the credential's
  // own permissionless rule (the deposit-carrying `RegisterCredential` is what
  // makes the ledger ask its `publish` handler), and the zero withdrawal is the
  // rule that stops it being usable as someone else's authorization witness.
  //
  // The *delegation* is a DAO poll, and `scripts/treasury/staking.ts` runs it
  // against a fresh deployment of this same stack: it closes the poll, presents
  // the certificate, and reads the controlling pool back off the ledger.
  // Nothing here can harvest rewards either - a devnet epoch is ~10 minutes and
  // rewards settle epochs later, so there is no reward to withdraw.
  checks.scenario("the treasury's stake credential");
  const stakeAddress = rewardAddressOf(stakeHash);
  await accepted(
    `register the treasury's script stake credential (RegisterCredential, deposit ${KEY_DEPOSIT} lovelace)`,
    admin,
    [stakeRegistrationPart({ stake: stakeCredential, deposit: KEY_DEPOSIT })],
  );
  const stakeAccount: AccountInfo = await provider.fetchAccountInfo(stakeAddress);
  checks.record(
    "the ledger reports the stake credential registered - its publish rule accepted RegisterCredential",
    stakeAccount.active,
    `accounts/${stakeAddress} -> active: ${stakeAccount.active}; ` +
      `pool_id ${stakeAccount.poolId ?? "(none)"}; controlled ${stakeAccount.balance} lovelace, ` +
      `rewards ${stakeAccount.rewards}. The credential is delegated by the DAO poll ` +
      `that scripts/treasury/staking.ts closes for it; a devnet run cannot harvest ` +
      `rewards, so it cannot prove the withdrawal rule's positive half either.`,
  );
  await expectRejected(
    checks,
    "a zero withdrawal from the stake credential (it refuses to be anyone's withdraw-0 witness)",
    { hash: stakeHash, purpose: "withdrawal" },
    () => buildWith(provider, admin, [zeroWithdrawal(stakeCredential)]),
  );

  // ----- the operator set, replaced by a vote -----------------------------
  //
  // The wallet's floor is read from the config settings UTxO, and that
  // instance's `propose_auth` is the effect's hash: the only way to write a new
  // operator set is a closed poll whose value binding is the set the community
  // voted for. One round, then the wallet spends - the new set's accepted, the
  // rotated-out operator's refused, so the change is the wallet's behaviour and
  // not a queued value.
  checks.scenario("the operator set, replaced by a vote");
  await fundStakeToken(provider, proposer, 1_000_000n);
  await fundStakeToken(provider, voter, 1_000_000n);
  const operatorPoll = await runPollRound({
    provider,
    dao,
    proposer,
    voter,
    results: [operatorEffectHash],
    label: "operator poll",
    accepted,
  });
  const votedConfig = walletConfigToData({
    members: votedOperators,
    threshold: THRESHOLD,
  });
  let proposeFrom = 0;
  const closeParts = await operatorPoll.closure(operatorEffect, (from) => {
    proposeFrom = from;
    return proposeParts({
      script: config,
      settingsUtxo: configUtxo,
      datum: configDatum,
      newValue: votedConfig,
      validFrom: from,
      proposeAuth: scriptCred(operatorEffectHash),
      // The closure already carries the winning effect's withdraw-0 (the
      // `EndProposal` ran it), so nothing is wired twice.
      authorizer: { manual: true },
      applyDelay: CONFIG_APPLY_DELAY,
    });
  });
  const roundHash = await accepted(
    `close the poll and Propose the new operator set (${votedOperators
      .map((h) => h.slice(0, 12))
      .join(", ")})`,
    admin,
    closeParts,
  );
  const nextApply = proposalTiming({
    validFrom: proposeFrom,
    applyDelay: CONFIG_APPLY_DELAY,
  }).nextApply;
  console.log(
    `  the operator change is queued until ${asDate(nextApply)}; waiting out the timelock ...`,
  );
  await waitUntilChainTimeMs(nextApply + 1_000, 120_000);
  // The queued value: what the `Propose` left at the config address, re-read
  // off the chain rather than assumed.
  const queuedUtxo = await scriptOutputOf(provider, roundHash, configAddr);
  const appliedHash = await accepted(
    "apply the operator change once the timelock has elapsed",
    admin,
    applyParts({
      script: config,
      settingsUtxo: queuedUtxo,
      datum: {
        current: configDatum.current,
        next: votedConfig,
        nextApply,
      },
      validFrom: await chainNowMs(),
      applyAuth: adminCred,
    }),
  );
  // From here the wallet must read the applied config, or its floor is the old
  // operator set's.
  ctx.config.utxo = await scriptOutputOf(provider, appliedHash, configAddr);

  checks.scenario("the new operator set governs");
  // 1 ADA: above the payout output's min-UTxO (849_070), and small enough that
  // the period's accumulated ADA (56 of 60) still admits it - the wallet's
  // signature floor has to be the bound that decides these two, nothing else.
  const newSet = await planSpend(ctx, wallet, {
    to: venue.enterpriseAddress,
    ada: 1n * ADA,
    signers: votedOperators,
  });
  await expectAccepted(
    checks,
    ctx,
    wallet,
    `a spend signed by the new operator set (${votedOperators
      .map((h) => h.slice(0, 12))
      .join(", ")})`,
    newSet,
    [admin, memberA, operatorC],
  );
  await expectRejected(
    checks,
    `a spend signed by the rotated-out operator (${memberA.keyHash.slice(0, 12)} ` +
      `with ${memberB.keyHash.slice(0, 12)}: only one of the two is still a member)`,
    walletRefusal,
    () =>
      planSpend(ctx, wallet, {
        to: venue.enterpriseAddress,
        ada: 1n * ADA,
        signers: liveOperators,
      }),
  );

  console.log(
    `All-bounds spend: ${first.tx.length / 2} bytes with reference scripts ` +
      `(ledger limit ${MAX_TX_BYTES}); inlined: ${inlined}`,
  );
  } catch (err) {
    return {
      flow: "assemble",
      checks: checks.checks,
      error: describeError(err),
    };
  }
  return { flow: "assemble", checks: checks.checks };
}

// --------------------------------------------------------------------- spends

interface SpendOptions {
  /** Destination of the main payout. */
  to: string;
  ada: bigint;
  usdcx?: bigint;
  token?: bigint;
  /** An additional payout to the service-fee address. */
  serviceFee?: bigint;
  /** A fee to state in the body, for driving the transaction-fee cap out of band. */
  declaredFee?: bigint;
  signers?: string[];
  settingsUtxo?: UTxO;
}

interface SpendPlan {
  tx: string;
  /** The fee the built transaction pays. */
  fee: bigint;
  /** The accumulator state the wallet carries once this spend lands. */
  next: WalletState;
}

/** Build (do not submit) one spend, leaving a consistent continuation state. */
async function planSpend(
  ctx: Context,
  wallet: Wallet,
  opts: SpendOptions,
  mode: ScriptMode = "reference",
): Promise<SpendPlan> {
  const nowMs = await chainNowMs();
  const slot = unixTimeToEnclosingSlot(nowMs, ctx.slotConfig);
  const validFrom = startMs(ctx.slotConfig, slot);
  const validUntil = startMs(ctx.slotConfig, slot + 100);

  const payout: Asset[] = [
    { unit: "lovelace", quantity: opts.ada.toString() },
  ];
  if (opts.usdcx) payout.push({ unit: ctx.usdcx, quantity: opts.usdcx.toString() });
  if (opts.token) payout.push({ unit: ctx.token, quantity: opts.token.toString() });

  const serviceFee = opts.serviceFee ?? 0n;
  const moved = { ada: opts.ada + serviceFee, usdcx: opts.usdcx ?? 0n };

  const period = periodEnd(validFrom, ctx.interval);
  const samePeriod = wallet.state.period === period;
  const next: WalletState = {
    period,
    ada: (samePeriod ? wallet.state.ada : 0n) + moved.ada,
    usdcx: (samePeriod ? wallet.state.usdcx : 0n) + moved.usdcx,
  };

  const removed =
    serviceFee > 0n
      ? [...payout, { unit: "lovelace", quantity: serviceFee.toString() }]
      : payout;
  const parts = walletSpendPartsWithReferences({
    wallet: wallet.ref,
    walletUtxo: wallet.utxo,
    settingsUtxo: opts.settingsUtxo ?? ctx.config.utxo,
    datum: walletDatumFor(wallet.spenders, period, next),
    payoutAddress: opts.to,
    payoutAmount: payout,
    changeAmount: subtractAssets(wallet.utxo.output.amount, removed),
    signers: opts.signers ?? ctx.members.map((m) => m.keyHash),
    spenders: wallet.spenders,
    validFrom,
    validUntil,
    mode,
  });

  const withFee: PartsInput = [
    ...(parts as unknown[]),
    // The service-fee cap reads the governed terms from the settings UTxO.
    referenceInput({ utxo: ctx.settings.utxo }),
    ...(serviceFee > 0n
      ? [outputPart(ctx.service.enterpriseAddress, serviceFee)]
      : []),
  ] as PartsInput;

  const built = await buildSpend(ctx, withFee, opts.declaredFee);
  return { ...built, next };
}

/**
 * Build `parts` with the admin paying, on the same devnet builder `buildWith`
 * uses. `declaredFee` states the body's fee outright, the only way to drive the
 * transaction-fee cap out of band (a real fee that large cannot fit in 16384
 * bytes).
 */
async function buildSpend(
  ctx: Context,
  parts: PartsInput,
  declaredFee?: bigint,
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
    payer: {
      changeAddress: ctx.admin.address,
      utxos: await ctx.admin.wallet.getUtxos(),
    },
    ...(declaredFee !== undefined && { fee: declaredFee }),
  });
  return { tx, fee };
}

/** The same spend with every witness inlined, built only to measure it. */
async function measureInlined(
  ctx: Context,
  wallet: Wallet,
  opts: SpendOptions,
): Promise<string> {
  try {
    const plan = await planSpend(ctx, wallet, opts, "inline");
    return `${plan.tx.length / 2} bytes`;
  } catch (err) {
    return firstLine(err);
  }
}

/**
 * Build, sign and submit, expecting the ledger to accept the transaction.
 * `signers` defaults to the wallet's operators; a spend signed by a *different*
 * set (the one a vote installed) passes its own.
 */
async function expectAccepted(
  checks: Checks,
  ctx: Context,
  wallet: Wallet,
  label: string,
  plan: SpendPlan,
  signers: Account[] = ctx.members,
): Promise<string> {
  // The payer funds the fee and its UTxOs are inputs, so it signs too.
  const hash = await submitSigned([ctx.admin, ...signers], plan.tx);
  await waitForTx(ctx.provider, hash);
  wallet.state = plan.next;
  wallet.utxo = await scriptOutputOf(ctx.provider, hash, wallet.address);
  checks.pass(
    label,
    `accepted (${hash.slice(0, 16)}..., ${plan.tx.length / 2} bytes, ` +
      `${Number(plan.fee) / 1_000_000} ADA fee; ${Number(wallet.state.ada) / 1_000_000} ADA ` +
      `and ${wallet.state.usdcx} USDCx charged)`,
  );
  return hash;
}

/**
 * Build, expecting the ledger to reject the transaction - and to be refused by
 * the script the check belongs to.
 *
 * The devnet harness evaluates every script locally before submitting, so the
 * refusal surfaces as a `TxBuildError` naming the failing script. A rejection
 * that is not the expected script - a fee, sizing, datum-encoding or
 * validity-range error, or a different bound firing - is recorded as a failure
 * with the ACTUAL refuser, so the assertion has teeth.
 */
async function expectRejected(
  checks: Checks,
  label: string,
  expected: RefusalExpectation,
  build: () => Promise<unknown>,
): Promise<void> {
  let failure: unknown;
  try {
    await build();
  } catch (err) {
    failure = err;
  }
  if (failure === undefined) {
    checks.fail(label, "the transaction was ACCEPTED");
    return;
  }

  const refusal = attributeRefusal(failure, expected);
  const hashes = Array.isArray(expected.hash) ? expected.hash : [expected.hash];
  const actual =
    refusal.script === undefined
      ? " (no script hash reported)"
      : ` [script ${refusal.script}]`;
  if (refusal.matched) {
    checks.pass(
      label,
      `rejected by ${hashes.join(" | ")} (${expected.purpose ?? "any purpose"})\n` +
        `evaluator:  ${refusal.message}${actual}`,
    );
    return;
  }
  checks.fail(
    label,
    `refused, but NOT by ${hashes.join(" | ")} (${expected.purpose ?? "any purpose"}):\n` +
      `${refusal.message}${actual}`,
  );
}

/** CLI: run the flow, print every check, and exit non-zero on any failure. */
async function main(): Promise<void> {
  const report = await runAssemble();
  printReport(report);
  const { passed, failed } = counts(report);
  console.log("");
  console.log(`${passed} held, ${failed} did not`);
  if (failed > 0 || report.error !== undefined) process.exit(1);
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
