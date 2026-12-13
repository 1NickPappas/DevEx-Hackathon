/**
 * The wallet driver's edge: the one place in `ui/` that names the off-chain
 * flows.
 *
 * The flows live in `off-chain/src/flows/` and are parameterised over a
 * `ChainContext` — one implementation, two drivers (the Node scripts pass a
 * mnemonic-backed account, the browser passes the visitor's wallet). This module
 * is the browser driver's thin adapter: it builds the context, calls the flow,
 * and returns what the flow confirmed. It adds no transaction logic of its own.
 *
 * Every call here is built and signed **in this browser, by the visitor's own
 * wallet**, and the visitor's wallet pays every fee. Nothing is signed for them.
 *
 * **Both the flows and the context are loaded on demand.** The flows pull in the
 * contracts library and Scalus (megabytes), and the context pulls in MeshJS and
 * the bundled blueprint; the mock pages must pay for none of that, so they are
 * reached through `import()` exactly the way `mesh-read.ts` is — a static import
 * here would put all of it in the first chunk. `ChainContext` is imported as a
 * *type*, which erases at build time and costs nothing.
 */
import type {
  ChainContext,
  TreasuryParams,
  VenueBlueprint,
  VenueDeployment,
} from "../../../off-chain/src/flows/index.js";

/** The addresses a deployment published, as the flow returned them. */
export type { DeploymentAddresses } from "../../../off-chain/src/flows/index.js";

/** What the venue leg did, end to end, as the flow reports it. */
export type { VenueSupply } from "../../../off-chain/src/flows/index.js";

/** How a treasury the visitor created is named back to the flows. */
export type TreasuryHandle = {
  /** The treasury's own base address (payment = the wallet script). */
  address: string;
};

/**
 * The flows, in their own chunk. Four call sites share this one specifier, so it
 * is named once rather than repeated.
 */
function loadFlows() {
  return import("../../../off-chain/src/flows/index.js");
}

/**
 * Build the browser context for a connected wallet key. `onTx` is told every
 * transaction id the wallet submits, in order, as it is submitted.
 */
export async function contextFor(
  walletKey: string,
  log?: (line: string) => void,
  onTx?: (txId: string) => void,
): Promise<ChainContext> {
  // Its own chunk: MeshJS plus the bundled blueprint, reached only from a click.
  const { buildChainContext, consoleLogger } = await import("@/lib/chain-context");
  return buildChainContext(walletKey, log ?? consoleLogger("walkthrough"), onTx);
}

/**
 * Deploy a treasury, built and signed by the visitor's wallet. Returns the
 * deployment's own addresses and the transaction ids it submitted.
 */
export async function deploy(ctx: ChainContext, params: TreasuryParams) {
  const { deployTreasury } = await loadFlows();
  return await deployTreasury(ctx, params);
}

/** Deposit into the treasury, with the datum its own validator requires. */
export async function fund(ctx: ChainContext, handle: TreasuryHandle, amountAda: number) {
  const { fundTreasury } = await loadFlows();
  return await fundTreasury(ctx, {
    treasuryAddress: handle.address,
    amountLovelace: BigInt(Math.round(amountAda * 1_000_000)),
  });
}

/** Run the worked-example poll round (subject: a SundaeSwap venue) to completion. */
export async function propose(ctx: ChainContext, handle: TreasuryHandle) {
  const { runPollRound } = await loadFlows();
  return await runPollRound(ctx, {
    treasuryAddress: handle.address,
    results: ["SundaeSwap"],
    label: "adopt a SundaeSwap venue",
  });
}

/** Register and delegate the treasury's stake credential, through its own rules. */
export async function delegate(ctx: ChainContext, handle: TreasuryHandle) {
  const { delegateStake } = await loadFlows();
  return await delegateStake(ctx, { treasuryAddress: handle.address });
}

/**
 * Provide liquidity to the adopted venue, end to end, and report what the flow
 * confirmed: the order is placed by the treasury's own spend; a devnet's own
 * scooper folds it and the position is redeemed home, while off a devnet the
 * settlement belongs to a *listed* scooper and the flow says so
 * (`stage: "awaiting-scooper"`) rather than inventing a finish. The caller
 * passes the instance `venue-record.ts` loaded, exactly as the Node driver hands
 * the record in.
 */
export async function supplyLiquidity(
  ctx: ChainContext,
  adopted: { deployment: VenueDeployment; venue: VenueBlueprint },
) {
  const { supplyVenueLiquidity } = await loadFlows();
  return await supplyVenueLiquidity(ctx, adopted);
}
