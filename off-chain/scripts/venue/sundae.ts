/**
 * The venue flow: a **real** DeFi venue on the devnet, and the treasury's
 * position in it.
 *
 * The treasury supplies liquidity to a real AMM, so the AMM's own validators
 * have to exist on the chain we test against. Nothing of SundaeSwap's is on a
 * Yaci devnet, so this stage deploys them itself, from the source pinned by
 * `scripts/venue/fetch-venue.sh` - and then holds the treasury to the two rules
 * `treasury/venue.ak` adds.
 *
 * It is a thin CLI over `src/flows/venue/deploy.ts`: this file owns what cannot
 * run in a browser (the provider, the mnemonic funder, the record on disk), and
 * the flow owns every transaction.
 *
 * Run: `just -f off-chain/Justfile venue` (needs a devnet running, and
 * `just -f off-chain/Justfile venue-fetch` to have built the venue).
 */
import { pathToFileURL } from "node:url";

import type { Report } from "../../src/flows/checks.js";
import { venueDeploy } from "../../src/flows/venue/deploy.js";
import { devnetFunder, makeProvider } from "../lib/devnet.js";
import {
  cli,
  finish,
  venueBlueprint,
  venueRevision,
  writeVenueRecord,
} from "../lib/venue-env.js";

/** Deploy the venue and the treasury that supplies liquidity to it. */
export async function runVenue(): Promise<Report> {
  const provider = makeProvider();
  const funder = await devnetFunder(provider);
  const result = await venueDeploy({
    provider,
    funder,
    venue: venueBlueprint(),
    revision: venueRevision(),
    log: (line) => console.log(` ${line}`),
  });
  if (result.deployment !== undefined) writeVenueRecord(result.deployment);
  return result.report;
}

async function main(): Promise<void> {
  finish(await runVenue());
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli(main);
}
