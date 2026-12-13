/**
 * The venue flow, a registry stage: **register the venue's delegate in the
 * treasury's own upgradeability registry**.
 *
 * The adapter (`treasury_liquidity_adapter.else`, a *forced forwarder*) only
 * spends its position when the registry's map names the adapter's own hash with
 * the delegate's hash as its value, AND the delegate's withdraw-0 runs. The
 * venue deploy leaves the treasury's registry empty, so a position parked at the
 * adapter cannot be spent until this entry exists - which is why registration
 * is the last prerequisite of the treasury's exit from the venue.
 *
 * It mirrors `scripts/treasury/registry.ts`'s key-authorised round, but against
 * **the treasury's registry** the venue deploy recorded rather than one this
 * flow deploys: read the registry UTxO off the chain, `Propose` the entry
 * (queued, not live), wait the deployment's `apply_delay`, submit the
 * permissionless `Apply`, and read the map back - it reports the adapter -> the
 * delegate.
 *
 * Run: `just -f off-chain/Justfile venue-register` (needs a devnet running and
 * a recorded deployment).
 */
import { pathToFileURL } from "node:url";

import type { Report } from "../../src/flows/checks.js";
import type { VenueStageResult } from "../../src/flows/venue/common.js";
import { venueRegister } from "../../src/flows/venue/register.js";
import { devnetFunder, makeProvider } from "../lib/devnet.js";
import { cli, finish, readVenueRecord, venueLog, writeVenueRecord } from "../lib/venue-env.js";

/** The stage, with the Node driver's own half around it. */
async function registerDelegate(): Promise<VenueStageResult> {
  const provider = makeProvider();
  const funder = await devnetFunder(provider);
  const result = await venueRegister({
    provider,
    funder,
    deployment: readVenueRecord(),
    log: venueLog,
  });
  writeVenueRecord(result.deployment);
  return result;
}

/** Install the adapter -> delegate entry the exit's custody rule demands. */
export async function runRegister(): Promise<Report> {
  return (await registerDelegate()).report;
}

async function main(): Promise<void> {
  const result = await registerDelegate();
  finish(result.report, result.txIds);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli(main);
}
