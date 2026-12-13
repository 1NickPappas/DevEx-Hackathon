/**
 * The venue flow's fourth stage: the pool the treasury supplies liquidity to.
 *
 * **The treasury never creates a pool.** Funding an AMM's reserves is what a
 * pool creator does - a different business from joining one - so the fixture
 * creates it with the funder's own ADA and the fixture's asset, and the
 * treasury's flow only ever joins a pool that already exists. That is also what
 * keeps the demo honest: the treasury's own action is an *order*, and the
 * venue's scooper is what turns it into a position.
 *
 * The venue's `pool.pool.mint` decides the creation, every clause read off the
 * pinned source (`validators/pool.ak`, `CreatePool`): the identifier comes from
 * the transaction's first input, the pair must be strictly ascending, and the
 * mint is exactly `{ref: 1, nft: 1, lp: floor(sqrt(a*b))}` and nothing else.
 *
 * Run: `just -f off-chain/Justfile venue-pool` (needs `venue` and `venue-fund`).
 */
import { pathToFileURL } from "node:url";

import type { Report } from "../../src/flows/checks.js";
import type { VenueStageResult } from "../../src/flows/venue/common.js";
import { venuePool } from "../../src/flows/venue/pool.js";
import { devnetFunder, makeProvider } from "../lib/devnet.js";
import {
  cli,
  finish,
  readVenueRecord,
  venueBlueprint,
  venueLog,
  writeVenueRecord,
} from "../lib/venue-env.js";

/** The stage, with the Node driver's own half around it. */
async function createPool(): Promise<VenueStageResult> {
  const provider = makeProvider();
  const funder = await devnetFunder(provider);
  const result = await venuePool({
    provider,
    funder,
    venue: venueBlueprint(),
    deployment: readVenueRecord(),
    log: venueLog,
  });
  writeVenueRecord(result.deployment);
  return result;
}

/** Create the fixture's pool, the one the treasury's order will be folded against. */
export async function runVenuePool(): Promise<Report> {
  return (await createPool()).report;
}

async function main(): Promise<void> {
  const result = await createPool();
  finish(result.report, result.txIds);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli(main);
}
