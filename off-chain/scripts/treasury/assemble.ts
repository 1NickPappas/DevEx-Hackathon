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
 *     cap, per-asset epoch cap, transaction-fee cap) are per-instance
 *     parameters of delegated restriction (`spenders`) scripts.
 *
 * Every bound is proven with a real transaction: an in-bounds spend is
 * accepted, and one spend per bound is driven out of bounds and rejected by
 * the ledger.
 *
 * Note on grouping: a wallet invokes *all* of its spenders on every spend, so
 * each spend carries one script witness per bound. The devnet's 16 KB
 * transaction limit means a wallet can only carry a couple of bounds before
 * the witness set no longer fits (which is why this script assembles one
 * wallet per bound-set, the pattern the library's own e2e uses). Composing all
 * of them into a single treasury needs the scripts published as reference
 * scripts first.
 *
 * Run against a live devnet (`just -f devnet/Justfile dev`):
 *   npx tsx scripts/treasury/assemble.ts
 */
import {
  applyParamsToScript,
  type Asset,
  type Data,
  mConStr0,
  type PartsInput,
  type PlutusScript,
  referenceInput,
  resolveScriptHash,
  type SlotConfig,
  stringToHex,
  type UTxO,
  unixTimeToEnclosingSlot,
} from "@meshsdk/core";
import {
  assetAllowListScript,
  type Credential,
  credentialToData,
  feeCapScript,
  fullRecipientAllowListScript,
  launchParts,
  lovelaceSpendingPeriodLimitScript,
  outputRefToData,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
  smartWalletScript,
  smartWalletScriptAddress,
  spendingPeriodStateToData,
  walletConfigToData,
  walletDepositParts,
  walletMintParts,
  walletSpendParts,
  type WalletDatum,
} from "@contracts-library/meshjs";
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
import { ALWAYS_TRUE, mintTestToken } from "../lib/fixtures.js";

const ADA = 1_000_000n;
const WALLET_TOKEN_NAME = stringToHex("treasury");
const USDCX_NAME = stringToHex("USDCx");
const TOKEN_NAME = stringToHex("TOK");
/** The community's ADA epoch cap, in lovelace. */
const ADA_CAP = 40n * ADA;
/** The community's per-epoch cap on the USDCx position. */
const USDCX_CAP = 1_000;
/** The service-fee rate the community set, in basis points (5%). */
const FEE_RATE_BPS = 500;
/** The floor our settings predicate enforces (1 hour, in ms). */
const APPLY_DELAY = 3_600_000;
/** The M-of-N floor the wallet config carries. */
const THRESHOLD = 2;
/** The deposit that funds each wallet: ADA, stablecoin and a spare token. */
const FUNDING: Asset[] = [
  { unit: "lovelace", quantity: (100n * ADA).toString() },
  { unit: "USDCX", quantity: "5000" },
  { unit: "TOK", quantity: "100" },
];

let passed = 0;
let failed = 0;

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

function quantityOf(amount: Asset[], unit: string): bigint {
  return BigInt(amount.find((a) => a.unit === unit)?.quantity ?? "0");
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

// --------------------------------------------------------------- parts helpers

/**
 * Bump a labelled output's coin: the wallet datum is large, so the builder's
 * default minimum coin is not enough.
 */
function fundOutput(parts: PartsInput, label: string, coin: string): PartsInput {
  if (Array.isArray(parts)) {
    return parts.map((part) => fundOutput(part, label, coin));
  }
  const entry = parts as {
    label?: string;
    output?: { amount?: { coin?: string; multiasset?: unknown } };
  };
  if (entry.label === label && entry.output?.amount !== undefined) {
    return {
      ...entry,
      output: { ...entry.output, amount: { ...entry.output.amount, coin } },
    } as PartsInput;
  }
  return parts;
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

/** Sign with several accounts (partial signatures) and submit. */
async function submitSigned(accounts: Account[], tx: string): Promise<string> {
  let signed = tx;
  for (const account of accounts) {
    signed = await account.wallet.signTx(signed, true);
  }
  return accounts[0].wallet.submitTx(signed);
}

// ------------------------------------------------------------------ the script

interface Spender {
  script: PlutusScript;
  /** State the wallet datum must carry after a spend with this outflow. */
  next(period: number, outflow: { ada: bigint; usdcx: bigint }): Data;
}

interface Wallet {
  tag: string;
  script: PlutusScript;
  address: string;
  hash: string;
  spenders: PlutusScript[];
  datum(period: number, outflow: { ada: bigint; usdcx: bigint }): WalletDatum;
  utxo: UTxO;
}

type SpenderFactory = (wallet: Credential) => Spender[];

async function main(): Promise<void> {
  const provider = makeProvider();
  console.log(`Connecting to the devnet ...`);
  const admin = await fundedAccount(provider);
  const memberA = await fundedAccount(provider, [2_000]);
  const memberB = await fundedAccount(provider, [2_000]);
  const venue = await fundedAccount(provider, [2_000]);
  const service = await fundedAccount(provider, [2_000]);
  /** An account that appears nowhere on any allow-list. */
  const stranger = await fundedAccount(provider, [2_000]);
  // One fresh funder per wallet: each funds (and therefore mints) its own test
  // assets, and a fresh account always has a clean collateral UTxO.
  const funders = [
    await fundedAccount(provider),
    await fundedAccount(provider),
    await fundedAccount(provider),
    await fundedAccount(provider),
  ];

  const slotConfig = await devnetSlotConfig();
  // A fixed period grid aligned with slots, so the period containing a
  // transaction's validity range is unambiguous.
  const interval = Math.round(1_000_000 * slotConfig.slotLength);

  // The M-of-N floor: two members, threshold two.
  const members = [memberA, memberB];

  // A test stablecoin and a second token that is deliberately absent from the
  // asset allow-list. Both live under the always-true fixture policy, and both
  // are minted again for each wallet's funding (a deposit sweeps them whole).
  const fixturePolicy = resolveScriptHash(ALWAYS_TRUE.cbor, "V3");
  const USDCX = fixturePolicy + USDCX_NAME;
  const TOKEN = fixturePolicy + TOKEN_NAME;
  console.log(`Test assets live under ${fixturePolicy}`);

  // ----- the base M-of-N settings instance (the wallet config) -------------

  const adminCred: Credential = { kind: "key", hash: admin.keyHash };
  const configSeed = (await admin.wallet.getUtxos())[0];
  const config = settingsScript({
    seedUtxo: configSeed.input,
    proposeAuth: adminCred,
    applyAuth: adminCred,
    applyDelay: 4_000,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const configAddr = settingsScriptAddress(config, NETWORK_ID);
  const configPolicy = resolveScriptHash(config.code, config.version);
  const configTx = await buildWith(
    provider,
    admin,
    launchParts({
      script: config,
      seedUtxo: configSeed,
      datum: {
        current: walletConfigToData({
          members: members.map((m) => m.keyHash),
          threshold: THRESHOLD,
        }),
        next: null,
        nextApply: null,
      },
      applyAuth: adminCred,
      networkId: NETWORK_ID,
    }),
  );
  const configHash = await signAndSubmit(admin, configTx);
  await waitForTx(provider, configHash);
  const configUtxo = await scriptOutputOf(provider, configHash, configAddr);
  console.log(`Wallet config (M-of-N) at ${configAddr}`);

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

  // ----- wallet 1: the recipient allow-list + the ADA epoch cap ------------

  const allowedPayer = await payerAddresses(admin);
  const w1 = await assemble(ctx, "recipients + ada cap", funders[0], (wallet) => [
    {
      script: fullRecipientAllowListScript({
        wallet,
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
      script: lovelaceSpendingPeriodLimitScript({
        wallet,
        walletTokenName: WALLET_TOKEN_NAME,
        interval,
        maxSpend: Number(ADA_CAP),
      }),
      next: (period, out) =>
        spendingPeriodStateToData({ period, accSpend: Number(out.ada) }),
    },
  ]);

  console.log(`\n${w1.tag} @ ${w1.address}`);
  await expectRejected("an unapproved recipient", () =>
    spendTx(ctx, w1, { to: stranger.enterpriseAddress, ada: 2n * ADA }),
  );
  await expectRejected("above the ADA epoch cap", () =>
    spendTx(ctx, w1, { to: venue.enterpriseAddress, ada: ADA_CAP + 5n * ADA }),
  );
  await expectRejected("below the M-of-N floor (one signature)", () =>
    spendTx(ctx, w1, {
      to: venue.enterpriseAddress,
      ada: 2n * ADA,
      signers: [memberA.keyHash],
    }),
  );
  // A settings UTxO that is not this wallet's config cannot supply the floor.
  await expectRejected("a foreign settings UTxO for the M-of-N floor", () =>
    spendTx(ctx, w1, {
      to: venue.enterpriseAddress,
      ada: 2n * ADA,
      settingsUtxo: ctx.settings.utxo,
    }),
  );
  await expectAccepted(ctx, "an in-bounds spend (allow-listed, under cap)", () =>
    spendTx(ctx, w1, { to: venue.enterpriseAddress, ada: 30n * ADA }),
  );

  // ----- wallet 2: the per-asset epoch cap + the asset allow-list ----------

  const w2 = await assemble(ctx, "asset cap + asset allow-list", funders[1], (wallet) => [
    {
      script: script(
        applyParamsToScript(
          findValidator(bundledBlueprint, "asset_period_limit.withdraw"),
          [
            credentialToData(wallet),
            WALLET_TOKEN_NAME,
            interval,
            fixturePolicy,
            USDCX_NAME,
            USDCX_CAP,
          ],
          "Mesh",
        ),
      ),
      next: (period, out) => mConStr0([period, Number(out.usdcx)]),
    },
    {
      script: assetAllowListScript({
        wallet,
        walletTokenName: WALLET_TOKEN_NAME,
        allowed: [[fixturePolicy, [USDCX_NAME]]],
      }),
      next: () => 0,
    },
  ]);

  console.log(`\n${w2.tag} @ ${w2.address}`);
  await expectRejected("above the per-asset epoch cap", () =>
    spendTx(ctx, w2, {
      to: venue.enterpriseAddress,
      ada: 5n * ADA,
      usdcx: BigInt(USDCX_CAP + 500),
    }),
  );
  await expectRejected("an asset outside the allow-list", () =>
    spendTx(ctx, w2, {
      to: venue.enterpriseAddress,
      ada: 5n * ADA,
      token: 5n,
    }),
  );
  await expectAccepted(ctx, "an in-bounds multi-token spend", () =>
    spendTx(ctx, w2, {
      to: venue.enterpriseAddress,
      ada: 20n * ADA,
      usdcx: BigInt(USDCX_CAP - 200),
    }),
  );

  // ----- wallet 3: our service-fee rate cap -------------------------------

  const w3 = await assemble(ctx, "service-fee rate cap", funders[2], (wallet) => [
    {
      script: script(
        applyParamsToScript(
          findValidator(bundledBlueprint, "treasury_fee_cap.withdraw"),
          [
            credentialToData(wallet),
            WALLET_TOKEN_NAME,
            treasuryPolicy,
            SETTINGS_TOKEN_NAME,
          ],
          "Mesh",
        ),
      ),
      next: () => 0,
    },
  ]);

  console.log(`\n${w3.tag} @ ${w3.address}`);
  // The fee is a share of the value the treasury moves, so a fee that is large
  // relative to the payout is out of band (5 ADA fee on a 6 ADA move).
  await expectRejected("a service fee above the community rate", () =>
    spendTx(ctx, w3, {
      to: service.enterpriseAddress,
      ada: 6n * ADA,
      fee: 5n * ADA,
      references: [ctx.settings.utxo],
    }),
  );
  await expectAccepted(ctx, "a payout with a fee inside the rate", () =>
    spendTx(ctx, w3, {
      to: venue.enterpriseAddress,
      ada: 39n * ADA,
      fee: ADA,
      references: [ctx.settings.utxo],
    }),
  );

  // ----- wallet 4: the transaction-fee bound ------------------------------

  const w4 = await assemble(ctx, "transaction-fee cap", funders[3], (wallet) => [
    {
      // Deliberately minute: every real transaction fee exceeds one lovelace.
      script: feeCapScript({
        wallet,
        walletTokenName: WALLET_TOKEN_NAME,
        maxFee: 1,
      }),
      next: () => 0,
    },
  ]);

  console.log(`\n${w4.tag} @ ${w4.address}`);
  await expectRejected("a transaction fee above the cap", () =>
    spendTx(ctx, w4, { to: venue.enterpriseAddress, ada: 2n * ADA }),
  );

  console.log("");
  console.log(`${passed} held, ${failed} did not`);
  if (failed > 0) process.exit(1);
}

// ------------------------------------------------------------------ assembly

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

/** Mint a wallet with `spenders` registered, then fund it. */
async function assemble(
  ctx: Context,
  tag: string,
  funder: Account,
  makeSpenders: SpenderFactory,
): Promise<Wallet> {
  const { provider, admin } = ctx;
  const adminCred: Credential = { kind: "key", hash: admin.keyHash };
  const seed = (await admin.wallet.getUtxos())[0];

  const wallet = smartWalletScript({
    seedUtxo: seed.input,
    settingsPolicy: ctx.config.policy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: WALLET_TOKEN_NAME,
    admin: adminCred,
  });
  const address = smartWalletScriptAddress(wallet, NETWORK_ID);
  const hash = resolveScriptHash(wallet.code, wallet.version);
  const walletCred: Credential = { kind: "script", hash };

  const spenders = makeSpenders(walletCred);
  const datum = (period: number, outflow: { ada: bigint; usdcx: bigint }) => ({
    spenders: spenders.map((s) => ({
      scriptHash: resolveScriptHash(s.script.code, s.script.version),
      data: s.next(period, outflow),
    })),
    depositors: [],
  });

  const mintParts = fundOutput(
    walletMintParts({
      script: wallet,
      walletTokenName: WALLET_TOKEN_NAME,
      seedUtxo: seed,
      datum: datum(0, { ada: 0n, usdcx: 0n }),
      admin: adminCred,
      registerScripts: spenders.map((s) => s.script),
      networkId: NETWORK_ID,
    }),
    "wallet",
    "3000000",
  );
  const mintHash = await signAndSubmit(
    admin,
    await buildWith(provider, admin, mintParts),
  );
  await waitForTx(provider, mintHash);
  const minted = await scriptOutputOf(provider, mintHash, address);

  const funding = FUNDING.map((a) =>
    a.unit === "USDCX" ? { ...a, unit: ctx.usdcx } : a.unit === "TOK" ? { ...a, unit: ctx.token } : a,
  );
  // Mint this wallet's own funding: a deposit takes the whole balance, so the
  // previous wallet's funding is not available again.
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
        script: wallet,
        walletUtxo: minted,
        datum: datum(0, { ada: 0n, usdcx: 0n }),
        deposit: funding,
      }),
    ),
  );
  await waitForTx(provider, depositHash);
  const utxo = await scriptOutputOf(provider, depositHash, address);

  return {
    tag,
    script: wallet,
    address,
    hash,
    spenders: spenders.map((s) => s.script),
    datum,
    utxo,
  };
}

// --------------------------------------------------------------------- spends

interface SpendOptions {
  /** Destination of the main payout. */
  to: string;
  ada: bigint;
  usdcx?: bigint;
  token?: bigint;
  /** An additional payout to the service-fee address. */
  fee?: bigint;
  signers?: string[];
  settingsUtxo?: UTxO;
  /** Extra reference inputs, e.g. our TreasurySettings UTxO for the fee cap. */
  references?: UTxO[];
}

/** Build (do not submit) one spend, leaving a consistent continuation state. */
async function spendTx(
  ctx: Context,
  wallet: Wallet,
  opts: SpendOptions,
): Promise<string> {
  const nowMs = await chainNowMs();
  const slot = unixTimeToEnclosingSlot(nowMs, ctx.slotConfig);
  const validFrom = startMs(ctx.slotConfig, slot);
  const validUntil = startMs(ctx.slotConfig, slot + 100);

  const payout: Asset[] = [
    { unit: "lovelace", quantity: opts.ada.toString() },
  ];
  if (opts.usdcx) payout.push({ unit: ctx.usdcx, quantity: opts.usdcx.toString() });
  if (opts.token) payout.push({ unit: ctx.token, quantity: opts.token.toString() });

  const fee = opts.fee ?? 0n;
  const outflow = {
    ada: opts.ada + fee,
    usdcx: opts.usdcx ?? 0n,
  };

  const removed = fee > 0n ? [...payout, { unit: "lovelace", quantity: fee.toString() }] : payout;
  const parts: PartsInput = walletSpendParts({
    script: wallet.script,
    walletUtxo: wallet.utxo,
    settingsUtxo: opts.settingsUtxo ?? ctx.config.utxo,
    datum: wallet.datum(periodEnd(validFrom, ctx.interval), outflow),
    payoutAddress: opts.to,
    payoutAmount: payout,
    changeAmount: subtractAssets(wallet.utxo.output.amount, removed),
    signers: opts.signers ?? ctx.members.map((m) => m.keyHash),
    spenderScripts: wallet.spenders,
    validFrom,
    validUntil,
  });

  const withFee: PartsInput = [
    ...(parts as unknown[]),
    ...(opts.references ?? []).map((u) => referenceInput({ utxo: u })),
    ...(fee > 0n ? [outputPart(ctx.service.enterpriseAddress, fee)] : []),
  ] as PartsInput;

  return buildWith(ctx.provider, ctx.admin, withFee as PartsInput);
}

/** Build, sign and submit, expecting the ledger to accept the transaction. */
async function expectAccepted(
  ctx: Context,
  label: string,
  build: () => Promise<string>,
): Promise<string> {
  const tx = await build();
  // The payer funds the fee and its UTxOs are inputs, so it signs too.
  const hash = await submitSigned([ctx.admin, ...ctx.members], tx);
  await waitForTx(ctx.provider, hash);
  console.log(`  v ${label} - accepted (${hash.slice(0, 16)}...)`);
  passed += 1;
  return hash;
}

/** Build, expecting the ledger to reject the transaction. */
async function expectRejected(
  label: string,
  build: () => Promise<string>,
): Promise<void> {
  try {
    await build();
  } catch (err) {
    const message = String((err as Error)?.message ?? err).split("\n")[0];
    console.log(`  v ${label} - rejected (${message.slice(0, 90)})`);
    passed += 1;
    return;
  }
  console.error(`  x ${label} - the transaction was ACCEPTED`);
  failed += 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
