/**
 * The venue's Node driver state: where its own build and the deployment record
 * live, and how a stage's output is printed.
 *
 * Everything the venue flows need is *data* they are handed: the venue's own
 * compiled blueprint, the deployment record, the provider and the account that
 * pays. This module is the only place the `.venue/` directory is named - the
 * flows under `src/flows/venue/` are browser-safe and never touch the
 * filesystem (see `src/flows/context.ts` for the same split).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { counts, printReport, type Report } from "../../src/flows/checks.js";
import { bigintReplacer, type VenueBlueprint } from "../../src/flows/venue/common.js";

/** Where `scripts/venue/fetch-venue.sh` clones and builds the venue. */
const VENUE_DIR = fileURLToPath(new URL("../../.venue/sundae/", import.meta.url));

/** The deployment record every stage reads and the stages before it wrote. */
export const RECORD = fileURLToPath(new URL("../../.venue/deployment.json", import.meta.url));

/**
 * The venue's own compiled validators, as the flows take them.
 *
 * It fails loudly when the venue has not been built: a flow cannot invent the
 * scripts it must pay, so the fix is named rather than guessed at.
 */
export function venueBlueprint(): VenueBlueprint {
  const path = `${VENUE_DIR}plutus.json`;
  if (!existsSync(path)) {
    throw new Error(
      `the venue is not built at ${path} - run \`just -f off-chain/Justfile venue-fetch\` first`,
    );
  }
  return JSON.parse(readFileSync(path, "utf8")) as VenueBlueprint;
}

/** The venue source revision its blueprint was built from. */
export function venueRevision(): string {
  const path = `${VENUE_DIR}.rev`;
  return existsSync(path) ? readFileSync(path, "utf8").trim() : "unknown";
}

/**
 * The deployment record as the previous stage left it.
 *
 * `T` is the shape the calling stage reads, so the record's typing stays at the
 * call site rather than becoming one loosely-typed blob here.
 */
export function readVenueRecord<T>(): T {
  if (!existsSync(RECORD)) {
    throw new Error(`no deployment record at ${RECORD} - run the venue stage first`);
  }
  return JSON.parse(readFileSync(RECORD, "utf8")) as T;
}

/** Write back the record a stage handed out, bigints as decimal strings. */
export function writeVenueRecord(record: unknown): void {
  writeFileSync(RECORD, `${JSON.stringify(record, bigintReplacer, 2)}\n`);
}

/** Where a stage's progress lines go: indented under the runner's own output. */
export function venueLog(line: string): void {
  console.log(` ${line}`);
}

/**
 * Print a stage's report, its transactions, and exit non-zero on any failure.
 *
 * The transaction ids are printed in full - a report a human or a judge reads
 * has to name what the chain accepted, not a truncated prefix.
 */
export function finish(report: Report, txIds: readonly string[] = []): void {
  if (txIds.length > 0) {
    console.log("\ntransactions:");
    for (const tx of txIds) console.log(`  ${tx}`);
  }
  printReport(report);
  const { passed, failed } = counts(report);
  console.log(`\n${passed} checks passed, ${failed} failed.`);
  if (failed > 0 || report.error !== undefined) process.exit(1);
}

/** Run a stage's `main`, printing any throw as the CLI's own failure. */
export function cli(main: () => Promise<void>): void {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
