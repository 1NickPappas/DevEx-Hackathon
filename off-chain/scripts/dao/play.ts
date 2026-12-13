/**
 * DAO deploy + play on a local Yaci devnet, via @contracts-library/meshjs.
 *
 * Deploys a Settings instance carrying the DAO's `DaoSettings` (thresholds,
 * timings, sibling validator hashes), then creates a token-weighted stake
 * position against the DAO stake validator — the DAO's entry action. Proves
 * the full stack end to end: Aiken library (on-chain) + MeshJS (off-chain) +
 * Yaci DevKit (devnet).
 *
 * Run against a live devnet (`just -f devnet/Justfile dev`):
 *   npx tsx scripts/dao/play.ts
 */

import {
  createStakePositionParts,
  type DaoSettings,
  daoSettingsToData,
  mintRedeemer,
  proposalScript,
  type ProposalThresholds,
  type ProposalTimingConfig,
  SETTINGS_TOKEN_NAME,
  settingsDatumToData,
  settingsScript,
  settingsScriptAddress,
  type SettingsDatum,
  type StakePositionDatum,
  stakeScript,
  stakeScriptAddress,
  voteScript,
} from "@contracts-library/meshjs";
import { resolveScriptHash } from "@meshsdk/core";

import {
  makeProvider,
  STORE_URL,
  signAndSubmit
} from "../lib/devnet.js";
import {
  buildWith,
  fundedAccount,
  NETWORK_ID,
  newTxBuilder,
  scriptOutputOf,
  spendableUtxos,
  waitForTx
} from "../../src/flows/chain.js";
import {
  ALWAYS_TRUE,
  mintTestToken
} from "../../src/flows/fixtures.js";

/** hex("stake") — the DAO's staked token name (minted by the fixture policy). */
const STAKE_TOKEN_NAME = "7374616b65";
const STAKE_QUANTITY = 1_000_000n;

const THRESHOLDS: ProposalThresholds = {
  create: 100_000n,
  cosign: 50_000n,
  accept: 100_000n,
  vote: 10_000n,
  execute: 200_000n,
};

const TIMINGS: ProposalTimingConfig = {
  draftLength: 60_000,
  votingLength: 60_000,
  tallyLength: 60_000,
};

async function main(): Promise<void> {
  const provider = makeProvider();
  console.log(`Connecting to the Yaci devnet at ${STORE_URL} ...`);

  // Two funded wallets: the position owner and the settings authority.
  const owner = await fundedAccount(provider, [5_000, 5_000]);
  const admin = await fundedAccount(provider, [5_000, 5_000]);

  // 1. Mint the DAO's governance token to the owner (always-true fixture policy).
  const policy = resolveScriptHash(ALWAYS_TRUE.cbor, "V3");
  const stakeTokenUnit = policy + STAKE_TOKEN_NAME;
  await mintTestToken(provider, owner, STAKE_QUANTITY, policy, STAKE_TOKEN_NAME);
  console.log(`Minted governance token ${stakeTokenUnit}`);

  // 2. Build the Settings script and derive its hash (the settings NFT policy),
  //    which parameterizes the DAO validators.
  const settingsSeed = spendableUtxos(await admin.wallet.getUtxos())[0];
  const settings = settingsScript({
    seedUtxo: settingsSeed.input,
    proposeAuth: { kind: "key", hash: admin.keyHash },
    applyAuth: { kind: "key", hash: admin.keyHash },
    applyDelay: 4_000,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const settingsAddr = settingsScriptAddress(settings, NETWORK_ID);
  const settingsPolicy = resolveScriptHash(settings.code, "V3");

  // 3. Derive the DAO stake / proposal / vote scripts from the settings policy.
  const daoParams = {
    stakeTokenPolicy: policy,
    stakeTokenName: STAKE_TOKEN_NAME,
    settingsPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
  const stake = stakeScript(daoParams);
  const proposal = proposalScript(daoParams);
  const vote = voteScript(daoParams);
  const stakeAddr = stakeScriptAddress(stake, NETWORK_ID);

  const daoSettings: DaoSettings = {
    thresholds: THRESHOLDS,
    timings: TIMINGS,
    stakeValidator: resolveScriptHash(stake.code, "V3"),
    proposalValidator: resolveScriptHash(proposal.code, "V3"),
    voteValidator: resolveScriptHash(vote.code, "V3"),
  };

  // 4. Launch the settings UTxO carrying the DaoSettings datum. Custom launch
  //    (not the library's buildLaunchTx) so the output carries enough ada for
  //    the large inline datum.
  const adminCol = (await admin.wallet.getCollateral!())[0];
  const launchTx = await newTxBuilder(provider)
    .mintPlutusScriptV3()
    .mint("1", settingsPolicy, SETTINGS_TOKEN_NAME)
    .mintRedeemerValue(mintRedeemer(0))
    .mintingScript(settings.code)
    .txIn(
      settingsSeed.input.txHash,
      settingsSeed.input.outputIndex,
      settingsSeed.output.amount,
      settingsSeed.output.address,
    )
    .txOut(settingsAddr, [
      { unit: "lovelace", quantity: "2000000" },
      { unit: settingsPolicy + SETTINGS_TOKEN_NAME, quantity: "1" },
    ])
    .txOutInlineDatumValue(
      settingsDatumToData({
        current: daoSettingsToData(daoSettings),
        next: null,
        nextApply: null,
      } satisfies SettingsDatum),
    )
    .requiredSignerHash(admin.keyHash)
    .txInCollateral(
      adminCol.input.txHash,
      adminCol.input.outputIndex,
      adminCol.output.amount,
      adminCol.output.address,
    )
    .changeAddress(admin.address)
    .selectUtxosFrom(spendableUtxos(await admin.wallet.getUtxos()))
    .complete();
  const launchHash = await signAndSubmit(admin, launchTx);
  await waitForTx(provider, launchHash);
  await scriptOutputOf(provider, launchHash, settingsAddr);
  console.log(`Deployed Settings instance (DaoSettings): ${launchHash}`);

  // 5. Create a token-weighted stake position.
  const seed = spendableUtxos(await owner.wallet.getUtxos())[0];
  const positionDatum: StakePositionDatum = {
    owner: { kind: "key", hash: owner.keyHash },
    delegatee: null,
    locks: [],
  };
  const tx = await buildWith(
    provider,
    owner,
    createStakePositionParts({
      script: stake,
      seedUtxo: seed,
      owner: { keyHash: owner.keyHash },
      datum: positionDatum,
      stakedTokens: [
        { unit: stakeTokenUnit, quantity: STAKE_QUANTITY.toString() },
      ],
    }),
  );
  const hash = await signAndSubmit(owner, tx);
  await waitForTx(provider, hash);
  const position = await scriptOutputOf(provider, hash, stakeAddr);

  const held = BigInt(
    position.output.amount.find((a) => a.unit === stakeTokenUnit)?.quantity ??
      "0",
  );
  if (held !== STAKE_QUANTITY) {
    throw new Error(`position holds ${held}, expected ${STAKE_QUANTITY}`);
  }

  console.log(`Created stake position: ${hash}`);
  console.log(`  stake address: ${stakeAddr}`);
  console.log(
    `  position UTxO: ${position.input.txHash}#${position.input.outputIndex}`,
  );
  console.log(`  governance token held: ${held}`);
  console.log("DAO deployed and a stake position created on Yaci.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
