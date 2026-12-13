/**
 * The four flows a browser driver calls, and the contract it meets them at.
 *
 * Everything under `src/flows/` is one implementation of every treasury
 * transaction, and it is driven two ways: the Node scripts hand the low-level
 * functions a mnemonic-backed `MeshWallet` and a `YaciProvider`, and the browser
 * hands these entry points a `ChainContext` built from the visitor's own CIP-30
 * wallet and a `BlockfrostProvider`. The entry points are thin: they unpack the
 * context into the payer, the provider and the log the flows below take, and
 * every transaction they build is built by those flows.
 *
 * They exist for the published site, where the visitor's wallet pays every fee
 * and signs every transaction. Nothing here signs for them: the `wallet` in the
 * context is the extension, and a refusal is the extension's own answer.
 *
 * This module is browser-safe (no `node:`, no `fs`, no `process.env`), so the
 * library build publishes it and the UI imports it directly.
 */

import type { PartsInput } from "@meshsdk/core";

import { accountOf, buildWith, chainFor, landTx, spendableUtxos } from "./chain.js";
import type { Account, ChainContext } from "./context.js";
import { decodeSettingsDatum } from "./chain-recover.js";
import { defaultPoolHex, delegationRound, poolHexOf } from "./delegate.js";
import {
  type DaoConfig,
  type DeploymentAddresses,
  deployTreasury as launchTreasury,
  demoDaoConfig,
  mergeDaoConfig,
  treasuryAt,
} from "./deploy.js";
import { depositInto } from "./deposit.js";
import { termsPollRound } from "./poll.js";
import { venueProfileOf } from "./venues.js";

export type { Account, ChainContext, ChainProvider, ChainWallet } from "./context.js";
export { chainFor, describeError } from "./chain.js";
export { DEMO_PHASES, proposalTimings } from "./dao-round.js";
export { ADOPT_HISTORY } from "./deploy.js";
export type { DaoConfig, DeploymentAddresses } from "./deploy.js";

/** The parameters a deployment form collects: the contracts' own names, all optional. */
export type TreasuryParams = Partial<DaoConfig>;

/** What `deployTreasury` returns: the addresses it published and what it submitted. */
export interface DeployedByWallet {
  addresses: DeploymentAddresses;
  txIds: string[];
}

/**
 * Deploy the whole bounded-treasury stack, built and signed by the visitor.
 *
 * The parameters are merged over the demo defaults *field by field*, so a form
 * that names only a fee rate keeps everything else - including the sixty-second
 * poll phases, which are part of the deployed configuration.
 */
export async function deployTreasury(
  ctx: ChainContext,
  params: TreasuryParams,
): Promise<DeployedByWallet> {
  const provider = chainFor(ctx);
  const funder = await accountOf(ctx.wallet, ctx.networkId);
  const merged = mergeDaoConfig(
    demoDaoConfig({ keyHash: funder.keyHash, address: funder.enterpriseAddress }),
    params,
  );
  if (!merged.ok) {
    throw new Error(`${merged.error}${merged.detail === undefined ? "" : `: ${merged.detail}`}`);
  }
  const deployed = await launchTreasury(merged.config, {
    provider,
    funder,
    blueprint: ctx.blueprint,
    log: ctx.log,
  });
  return { addresses: deployed.addresses, txIds: deployed.txIds };
}

/** Deposit into a treasury, in the datum its own validator requires. */
export async function fundTreasury(
  ctx: ChainContext,
  args: { treasuryAddress: string; amountLovelace: bigint },
): Promise<{ txId: string }> {
  const provider = chainFor(ctx);
  const payer = await accountOf(ctx.wallet, ctx.networkId);
  const txId = await depositInto({
    provider,
    payer,
    walletAddress: args.treasuryAddress,
    amount: args.amountLovelace,
    log: ctx.log,
  });
  return { txId };
}

/** What every entry point below builds its transactions with. */
async function lander(
  ctx: ChainContext,
  txIds: string[],
): Promise<(label: string, payer: Account, parts: PartsInput) => Promise<string>> {
  const provider = chainFor(ctx);
  const log = ctx.log ?? ((): void => {});
  return async (label, payer, parts) => {
    const hash = await landTx(
      provider,
      label,
      async () =>
        buildWith(
          provider,
          payer,
          parts,
          spendableUtxos(await payer.wallet.getUtxos()),
        ),
      [payer],
      log,
    );
    txIds.push(hash);
    return hash;
  };
}

/**
 * Run one poll round about a treasury's fee terms, start to finish, and return
 * the transactions it submitted plus the winner it committed.
 *
 * `results` names what the poll is *about*; the executable winner is built here
 * (a bounds effect queueing a lower fee rate behind the instance's own timelock),
 * because a poll cannot close unless its option 0's withdraw-0 is in the closing
 * transaction. A `results[0]` the repo does not know as a venue id names the
 * worked example, and the default venue profile is adopted.
 */
export async function runPollRound(
  ctx: ChainContext,
  args: { treasuryAddress: string; results: string[]; label: string },
): Promise<{ txIds: string[]; status: string; winner: string }> {
  const provider = chainFor(ctx);
  const payer = await accountOf(ctx.wallet, ctx.networkId);
  const txIds: string[] = [];
  const accepted = await lander(ctx, txIds);
  const ref = await treasuryAt(args.treasuryAddress, {
    provider,
    funder: payer,
    blueprint: ctx.blueprint,
    log: ctx.log,
  });
  const settingsDatum = decodeSettingsDatum(ref.settings.utxo.output.plutusData);
  if (settingsDatum === null) {
    throw new Error(
      `the fee-terms instance of ${args.treasuryAddress} carries no settings datum`,
    );
  }
  const venue = venueProfileOf(args.results[0]);
  const winner = await termsPollRound({
    provider,
    dao: ref.dao,
    settings: ref.settings,
    settingsDatum,
    terms: { beneficiary: ref.terms.beneficiary, rateBps: ref.terms.rateBps },
    nextRateBps: ref.terms.rateBps === 0 ? 100 : Math.max(0, ref.terms.rateBps - 50),
    subject: venue.orderScriptHash,
    label: args.label,
    proposer: payer,
    voter: payer,
    registrar: payer,
    closer: payer,
    accepted,
    ...(provider.devnet === true ? {} : { createWindowMs: 120_000 }),
    ttlMs: provider.devnet === true ? 30_000 : 300_000,
  });
  return { txIds, status: "closed", winner };
}

/**
 * Register and delegate a treasury's stake credential, through its own rules:
 * the credential's registration, the authorising poll, and the closure
 * certificate. `poolId` names a pool (`pool1...` or its 56-hex cold key hash);
 * unset, the chain's own default is used.
 */
export async function delegateStake(
  ctx: ChainContext,
  args: { treasuryAddress: string; poolId?: string },
): Promise<{ txIds: string[]; stakeAddress: string; poolId: string }> {
  const provider = chainFor(ctx);
  const payer = await accountOf(ctx.wallet, ctx.networkId);
  const txIds: string[] = [];
  const accepted = await lander(ctx, txIds);
  const ref = await treasuryAt(args.treasuryAddress, {
    provider,
    funder: payer,
    blueprint: ctx.blueprint,
    log: ctx.log,
  });
  const poolHex = args.poolId === undefined ? await defaultPoolHex(provider) : poolHexOf(args.poolId);
  const { stakeAddress, poolId } = await delegationRound({
    provider,
    ref,
    poolHex,
    payer,
    proposer: payer,
    voter: payer,
    accepted,
    ...(provider.devnet === true ? {} : { createWindowMs: 120_000 }),
  });
  return { txIds, stakeAddress, poolId };
}
