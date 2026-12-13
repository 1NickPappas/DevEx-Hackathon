/**
 * The venue flow's last stage: **the treasury redeems its position**.
 *
 * `venue-scoop` leaves the treasury's LP parked at the adapter's address
 * (`treasury_liquidity_adapter.else`), labelled with the treasury's own
 * `PositionDatum`. The adapter is a *forced forwarder*: it admits a spend only
 * while (a) the treasury's registry maps the adapter's own hash to the
 * delegate's hash and (b) that delegate's withdraw-0 runs in the same
 * transaction. So the exit is not "spend the position" but "spend the position
 * *through the adapter*, with the delegate registered and present".
 *
 * What this run does, in order:
 *
 *  1. **Opens the delegate's reward account**, in a transaction of its own (a
 *     *legacy* registration certificate needs no script approval). The ledger
 *     refuses a withdraw-0 whose account does not exist yet, and certificates
 *     are not applied before that check - which is why the registration cannot
 *     ride the redeem. Idempotent: a second run reports it already exists.
 *  2. **Redeems**: it finds the position UTxO at the adapter carrying the
 *     venue's LP, runs the adapter's `validate_forward`, and pays the pair back
 *     to the treasury's own wallet.
 *  3. **Proves the custody rule** by building the same spend aimed at a key
 *     address and at a non-allow-listed venue, and reporting the refusals.
 *
 * The exit pays a fee and needs collateral, so it is signed by a **fresh**
 * payer (the funder's own UTxOs were just spent by the stage before it); the
 * registration and the treasury's own wallet are the funder's.
 *
 * Run: `just -f off-chain/Justfile venue-redeem` (needs a devnet, the
 * deployment, a registration and a position at the adapter).
 */
import { pathToFileURL } from "node:url";

import { fundedAccount, type Account, type ChainProvider } from "../../src/flows/chain.js";
import type { Report } from "../../src/flows/checks.js";
import type { VenueStageResult } from "../../src/flows/venue/common.js";
import { venueRedeem } from "../../src/flows/venue/redeem.js";
import { devnetFunder, makeProvider } from "../lib/devnet.js";
import { cli, finish, readVenueRecord, venueLog, writeVenueRecord } from "../lib/venue-env.js";

/** The Node driver's half: the devnet's provider, its funder and a fresh payer. */
async function driver(): Promise<{
  provider: ChainProvider;
  funder: Account;
  feePayer: Account;
}> {
  const provider = makeProvider();
  const funder = await devnetFunder(provider);
  // The exit pays a fee and needs collateral; a devnet can brew a fresh payer,
  // and the funder's own UTxOs were just spent by the scoop before this stage.
  const feePayer = await fundedAccount(provider, [6, 2]);
  return { provider, funder, feePayer };
}

/** Redeem the position, and record the redemption and the refusals it proved. */
async function redeem(): Promise<VenueStageResult> {
  const { provider, funder, feePayer } = await driver();
  const result = await venueRedeem({
    provider,
    funder,
    feePayer,
    deployment: readVenueRecord(),
    log: venueLog,
  });
  writeVenueRecord(result.deployment);
  return result;
}

/** The exit, as the full-flow runner calls it: redeem and report. */
export async function runVenueRedeem(): Promise<Report> {
  return (await redeem()).report;
}

async function main(): Promise<void> {
  const result = await redeem();
  finish(result.report, result.txIds);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli(main);
}
