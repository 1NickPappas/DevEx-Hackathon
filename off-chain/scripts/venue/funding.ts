/**
 * The venue flow, second stage: the fixture's asset, minted and **deposited into
 * the treasury wallet**.
 *
 * Why this exists at all. The treasury can only submit a liquidity order for an
 * asset pair, and the treasury's wallet holds ADA plus its own state token - one
 * asset. So the fixture gives it a second one. Nothing here is a treasury
 * action: a deposit moves value *in*, so no bound applies, and the mint is the
 * fixture's own always-true policy.
 *
 * The deposit goes through the library's own path (`walletDepositParts`) rather
 * than a bare output at the wallet's address, which is why the check at the end
 * is not "a token arrived" but "a token arrived and the wallet's datum still
 * decodes with the same spenders".
 *
 * Reads the deployment the first stage recorded, and leaves it untouched: the
 * next stage (the order) reads the wallet's UTxO from the chain.
 *
 * Run: `just -f off-chain/Justfile venue-fund` (needs a devnet running, and
 * `just -f off-chain/Justfile venue` to have deployed the venue).
 */
import { pathToFileURL } from "node:url";

import type { Report } from "../../src/flows/checks.js";
import type { VenueStageResult } from "../../src/flows/venue/common.js";
import { venueFunding } from "../../src/flows/venue/funding.js";
import { devnetFunder, makeProvider } from "../lib/devnet.js";
import { cli, finish, readVenueRecord, venueLog } from "../lib/venue-env.js";

/** The stage, with the Node driver's own half around it. */
async function fund(): Promise<VenueStageResult> {
  const provider = makeProvider();
  const funder = await devnetFunder(provider);
  return venueFunding({
    provider,
    funder,
    deployment: readVenueRecord(),
    log: venueLog,
  });
}

/** Mint the fixture's asset and deposit it into the treasury's own wallet. */
export async function runVenueFunding(): Promise<Report> {
  return (await fund()).report;
}

async function main(): Promise<void> {
  const result = await fund();
  finish(result.report, result.txIds);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli(main);
}
