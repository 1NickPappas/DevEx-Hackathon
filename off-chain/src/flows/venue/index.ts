/**
 * The venue, as one flow a driver meets at `ChainContext`.
 *
 * The treasury's venue leg has two halves, and only one of them is ours:
 *
 *  - **ours** - the treasury's own actions. It escrows an order at the venue's
 *    order script (`venueDepositOrder`), it spends the position the venue pays it
 *    (`venueRedeem`), and, on a devnet, *our* scooper folds the order
 *    (`venueScoop`) because the venue's rules leave scooping permissionless.
 *  - **the venue's** - the settlement itself. On a public venue a **listed**
 *    scooper executes the order when it chooses, so the order can be neither
 *    caused nor timed by us: `watchVenueSettlement` follows the order's out-ref
 *    and the adapter, and reports what it saw.
 *
 * `supplyVenueLiquidity` is the whole leg behind that seam: it places the order,
 * then either settles it with our own scooper and redeems (a devnet) or watches
 * for a listed scooper and reports honestly (a public venue). Everything here is
 * browser-safe, and the deployment record it works from is data the caller
 * hands in - the Node driver reads it from `off-chain/.venue/deployment.json`.
 */

import { accountOf, chainFor, scriptOutputOf } from "../chain.js";
import type { ChainContext } from "../context.js";
import type {
  OutRef,
  VenueBlueprint,
  VenueDeployment,
  VenueStageResult,
} from "./common.js";
import { venueDepositOrder } from "./order.js";
import { venueRedeem } from "./redeem.js";
import { venueScoop } from "./scoop.js";
import { watchVenueSettlement } from "./watch.js";

export type { VenueBlueprint, VenueDeployment, VenueStageResult } from "./common.js";
export { venueDeploy } from "./deploy.js";
export { venueFunding } from "./funding.js";
export { venueDepositOrder, venueWithdrawalOrder } from "./order.js";
export { venuePool } from "./pool.js";
export { venueRedeem } from "./redeem.js";
export { venueRegister } from "./register.js";
export { venueScoop } from "./scoop.js";
export { watchVenueSettlement } from "./watch.js";
export type { VenueSettlement } from "./watch.js";

/** How far this flow got, in terms of who did what. */
export type VenueStage =
  /** The order is placed and sits at the order script; a listed scooper owes it. */
  | "awaiting-scooper"
  /** The order settled and the treasury's position was redeemed home. */
  | "redeemed";

/** The treasury's position, as the chain holds it. */
export interface VenuePosition {
  /** The position's out-ref at the adapter's address. */
  utxo: OutRef;
  /** The LP the position holds, and the unit it is denominated in. */
  lp: string;
  lpUnit: string;
}

/** What the venue leg did, end to end. */
export interface VenueSupply {
  stage: VenueStage;
  /** Every transaction this run submitted, in order - ours, never a scooper's. */
  txIds: string[];
  /** One line saying exactly who settled the order, or that nobody has. */
  note: string;
  position?: VenuePosition;
}

/** How long to watch for a listed scooper when the caller names no budget. */
const DEFAULT_WATCH_MS = 300_000;

/**
 * A stage reports its failures rather than throwing (the checks are the point),
 * so a flow driving stages has to raise the one it could not continue past - and
 * raise the stage's **own** reason, not a symptom of it downstream.
 */
function settled(stage: VenueStageResult): VenueStageResult {
  if (stage.report.error !== undefined) {
    throw new Error(`${stage.report.flow}: ${stage.report.error}`);
  }
  return stage;
}

function required<T>(value: T | undefined, what: string): T {
  if (value === undefined) {
    throw new Error(
      `the venue deployment does not name ${what} - deploy the venue first ` +
        "(`just -f off-chain/Justfile venue-boot` on a devnet)",
    );
  }
  return value;
}

/** The LP unit a pool issues: its policy plus the pool's LP asset name. */
function lpUnitOf(deployment: VenueDeployment): { poolHash: string; lpUnit: string } {
  const poolHash = required(deployment.pool?.hash, "the pool's script hash");
  const lpName = required(deployment.pool?.lpName, "the pool's LP asset name");
  return { poolHash, lpUnit: `${poolHash}${lpName}` };
}

/**
 * The treasury's whole venue leg, one call at a time: **place, settle, redeem**.
 *
 * The order it places is the treasury's own (a `WalletDatum`-carrying wallet
 * UTxO spent through its bounds, paying the venue's order script with the
 * adapter as the destination), so it is the same transaction on a devnet and
 * against a public instance.
 *
 * What happens after that is the venue's business, and this flow says so:
 *
 *  - on a devnet (`provider.devnet`), scooping is permissionless and the
 *    driver's own scooper is right here, so the order is folded and the position
 *    redeemed in the same call - the run finishes;
 *  - off a devnet, the settlement belongs to a **listed scooper**, which this
 *    flow can neither cause nor time. It watches the order's out-ref and the
 *    adapter for up to `watchMs`, and then either redeems the position that
 *    landed or reports `"awaiting-scooper"` - never a finish it did not see.
 *
 * The deposit needs the treasury's wallet to hold the pair's second asset
 * (`venueFunding` deposits it, through the wallet's own path).
 */
export async function supplyVenueLiquidity(
  ctx: ChainContext,
  args: {
    /** The adopted venue instance: what the venue stages published. */
    deployment: VenueDeployment;
    /** The venue's own compiled validators, as data (its `aiken build`). */
    venue: VenueBlueprint;
    /** How long to watch for a listed scooper, in ms (off a devnet). */
    watchMs?: number;
  },
): Promise<VenueSupply> {
  const provider = chainFor(ctx);
  const payer = await accountOf(ctx.wallet, ctx.networkId);
  const log = ctx.log;
  const { deployment } = args;

  const orderAddress = required(deployment.order?.address, "the venue's order script address");
  const adapterAddress = required(deployment.adapter?.address, "the adapter's address");
  const { poolHash, lpUnit } = lpUnitOf(deployment);

  // ----- 1. ours: the treasury's order lands at the venue's order script ----
  const placed = settled(
    await venueDepositOrder({
      provider,
      funder: payer,
      deployment,
      ...(log === undefined ? {} : { log }),
    }),
  );
  const txIds = [...placed.txIds];
  const orderTx = placed.txIds[placed.txIds.length - 1];
  if (orderTx === undefined) {
    throw new Error("the deposit stage submitted no order transaction");
  }
  // The order's own output, read back off the chain: a scooper spends the UTxO,
  // so the watch has to be anchored on the out-ref while it still exists.
  const orderOut = (await scriptOutputOf(provider, orderTx, orderAddress)).input;

  // ----- 2. whose scoop? ----------------------------------------------------
  if (provider.devnet === true) {
    const folded = settled(
      await venueScoop({
        provider,
        funder: payer,
        venue: args.venue,
        deployment: placed.deployment,
        ...(log === undefined ? {} : { log }),
      }),
    );
    txIds.push(...folded.txIds);
    const position = positionFrom(folded.deployment.position, lpUnit, poolHash);
    const redeemed = settled(
      await venueRedeem({
        provider,
        funder: payer,
        deployment: folded.deployment,
        ...(log === undefined ? {} : { log }),
      }),
    );
    txIds.push(...redeemed.txIds);
    return {
      stage: "redeemed",
      txIds,
      note:
        "our own scooper folded the order (the venue leaves scooping " +
        "permissionless) and the position was redeemed to the treasury",
      position,
    };
  }

  const settlement = await watchVenueSettlement({
    provider,
    order: orderOut,
    orderAddress,
    adapterAddress,
    poolHash,
    timeoutMs: args.watchMs ?? DEFAULT_WATCH_MS,
    ...(log === undefined ? {} : { log }),
  });
  if (settlement.position === undefined) {
    return {
      stage: "awaiting-scooper",
      txIds,
      note:
        `the order is placed and sits at ${orderAddress} (${orderOut.txHash}); its ` +
        "settlement belongs to the venue's listed scoopers, which this flow can " +
        "neither cause nor time - wait, then drive the flow again",
    };
  }

  // ----- 3. ours: a listed scooper settled it, so the exit is ours again ----
  const position = positionFrom(
    {
      utxo: settlement.position.input,
      lp: settlement.position.output.amount.find((asset) => asset.unit === lpUnit)?.quantity,
    },
    lpUnit,
    poolHash,
  );
  const redeemed = settled(
    await venueRedeem({
      provider,
      funder: payer,
      deployment: placed.deployment,
      ...(log === undefined ? {} : { log }),
    }),
  );
  txIds.push(...redeemed.txIds);
  return {
    stage: "redeemed",
    txIds,
    note:
      "a listed scooper settled the order (the settlement was the venue's, not " +
      "ours); the position it paid the adapter was redeemed to the treasury",
    position,
  };
}

/** A position as the flow reports it, from the record a scoop left. */
function positionFrom(
  position: { utxo?: OutRef | null; lp?: string } | undefined,
  lpUnit: string,
  poolHash: string,
): VenuePosition {
  if (position?.utxo === undefined || position.utxo === null) {
    throw new Error(
      `the scoop left no position at the adapter: no ${poolHash.slice(0, 12)}... LP is there`,
    );
  }
  return { utxo: position.utxo, lp: position.lp ?? "0", lpUnit };
}
