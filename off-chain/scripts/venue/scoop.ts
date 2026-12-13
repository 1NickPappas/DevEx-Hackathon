/**
 * The venue flow's fifth stage: the scoop, which turns the treasury's order into
 * the treasury's **position**.
 *
 * `venue-order` leaves the treasury's value escrowed at the venue's order
 * script. Nothing moves it until a *scooper* processes the order against the
 * pool, and that is this stage: the pool's own `PoolScoop` rules decide it, with
 * no discretion left to the scooper. Our settings carry
 * `authorized_scoopers: None`, which the venue reads as *permissionless*, so
 * this run's scooper is any scooper - which is exactly the licence the devnet
 * flow takes. On a public venue the same order belongs to a listed scooper of
 * that venue's, and this stage is not run at all.
 *
 * `--withdrawal` folds the treasury's withdrawal order instead, selected by
 * kind and by the out-ref `venue-withdraw` recorded.
 *
 * Run: `just -f off-chain/Justfile venue-scoop [-- --withdrawal]` (needs a
 * devnet, the deployment, `venue-pool` and a submitted order).
 */
import { pathToFileURL } from "node:url";

import type { Account, ChainProvider } from "../../src/flows/chain.js";
import type { Report } from "../../src/flows/checks.js";
import type { VenueStageResult } from "../../src/flows/venue/common.js";
import { venueScoop } from "../../src/flows/venue/scoop.js";
import { devnetFunder, makeProvider } from "../lib/devnet.js";
import {
  cli,
  finish,
  readVenueRecord,
  venueBlueprint,
  venueLog,
  writeVenueRecord,
} from "../lib/venue-env.js";

/** The Node driver's half: the devnet's provider and its funded account. */
async function driver(): Promise<{ provider: ChainProvider; funder: Account }> {
  const provider = makeProvider();
  const funder = await devnetFunder(provider);
  return { provider, funder };
}

/** Fold one order against the pool with our own scooper, and record the result. */
async function scoop(fold?: "deposit" | "withdrawal"): Promise<VenueStageResult> {
  const { provider, funder } = await driver();
  const result = await venueScoop({
    provider,
    funder,
    venue: venueBlueprint(),
    deployment: readVenueRecord(),
    ...(fold === undefined ? {} : { fold }),
    log: venueLog,
  });
  writeVenueRecord(result.deployment);
  return result;
}

/** Fold the oldest order waiting at the order script - the deposit path. */
export async function runVenueScoop(): Promise<Report> {
  return (await scoop()).report;
}

async function main(): Promise<void> {
  const result = await scoop(process.argv.includes("--withdrawal") ? "withdrawal" : undefined);
  finish(result.report, result.txIds);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli(main);
}
