/**
 * The venue flow, third stage: **the treasury's own DeFi action** - it submits a
 * liquidity order to the venue's order script.
 *
 * This is what "provide liquidity" means here. The treasury does not call the
 * pool: it pays the venue's `order` script the assets plus a datum that names
 * where the result must go, and a permissionless scooper later executes the
 * order against a pool, paying the LP to that destination. The destination we
 * name is our own adapter, with the `PositionDatum` label attached - which is
 * why "positions return to the treasury" is a property of the venue's rules
 * rather than our bookkeeping.
 *
 * Two things are checked, and the second is the interesting one: the order
 * lands at the order script's address with the datum we meant, and the *same*
 * spend aimed straight at the pool's address is refused by the treasury's own
 * recipient allow-list.
 *
 * `--withdrawal` is the exit's other half: the same order script, the same
 * treasury, but a `Withdrawal` order that sends a slice of ADA out and the LP
 * back for burning - the order half of `venue-scoop-withdrawal`.
 *
 * Run: `just -f off-chain/Justfile venue-order [-- --withdrawal]` (needs a
 * devnet, the deployment, and `venue-fund`).
 */
import { pathToFileURL } from "node:url";

import type { Account, ChainProvider } from "../../src/flows/chain.js";
import type { Report } from "../../src/flows/checks.js";
import { venueDepositOrder, venueWithdrawalOrder } from "../../src/flows/venue/order.js";
import type { VenueStageResult } from "../../src/flows/venue/common.js";
import { devnetFunder, makeProvider } from "../lib/devnet.js";
import { cli, finish, readVenueRecord, venueLog, writeVenueRecord } from "../lib/venue-env.js";

/** The Node driver's half: the devnet's provider and its funded account. */
async function driver(): Promise<{ provider: ChainProvider; funder: Account }> {
  const provider = makeProvider();
  const funder = await devnetFunder(provider);
  return { provider, funder };
}

/** Place the treasury's deposit order, and record what the stage left behind. */
async function deposit(): Promise<VenueStageResult> {
  const { provider, funder } = await driver();
  const result = await venueDepositOrder({
    provider,
    funder,
    deployment: readVenueRecord(),
    log: venueLog,
  });
  writeVenueRecord(result.deployment);
  return result;
}

/** Place the treasury's withdrawal order, and record the out-ref it left. */
async function withdraw(): Promise<VenueStageResult> {
  const { provider, funder } = await driver();
  const result = await venueWithdrawalOrder({
    provider,
    funder,
    deployment: readVenueRecord(),
    log: venueLog,
  });
  writeVenueRecord(result.deployment);
  return result;
}

/** The treasury's deposit order: value escrowed at the venue's order script. */
export async function runVenueOrder(): Promise<Report> {
  return (await deposit()).report;
}

async function main(): Promise<void> {
  const result = process.argv.includes("--withdrawal") ? await withdraw() : await deposit();
  finish(result.report, result.txIds);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli(main);
}
