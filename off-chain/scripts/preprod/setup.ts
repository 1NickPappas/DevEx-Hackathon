/**
 * Set up one DAO on the network this machine is configured for, so the UI has
 * something real to verify against.
 *
 * It goes through the running deployment service instead of deploying itself:
 * the service owns the store that the UI's directory reads (`GET /api/daos`),
 * so going through it is what makes the new treasury appear on the landing
 * page. That is also why this is a script and not a second deploy path - there
 * is one place that deploys, and the UI uses it too.
 *
 * Idempotent by design. A deployment parks 50 ADA per published reference
 * script - four bounds here, so `5 x 50 = 250 ADA` parked plus a 200 ADA
 * reserve - and re-running is cheap only if it does nothing: it reports what is
 * already there and stops, unless `--force` asks for another one.
 *
 * The configuration is deliberately operable rather than a copy of the form's
 * placeholders: the operator and the fee beneficiary are the *funding wallet's
 * own* key hash, so whoever holds MNEMONIC can actually spend inside the bounds
 * and actually collects the fee. The recipient allow-list names that same key,
 * which is the one destination that wallet can already pay.
 *
 *   just -f off-chain/Justfile preprod-setup          # deploy, or report
 *   just -f off-chain/Justfile preprod-setup --force  # deploy anyway
 *
 * `--venue <id>` is how a treasury is given the *rules* it needs to use a real
 * DeFi venue: the venue's order script becomes a recipient (the only address the
 * treasury may pay, which is where a liquidity supply and a liquidity exit both
 * go) and `--pool-asset <unit>` puts the pool's tokens in the asset allow-list
 * (a supply pays the pair's second asset, an exit pays the LP token back). The
 * venues are in `scripts/venue/venues.ts`.
 *
 *   just -f off-chain/Justfile preprod-setup --venue minswap-v2 --pool-asset <unit> --dry
 *   just -f off-chain/Justfile preprod-setup --venue minswap-v2 --check
 *
 * `--dry` prints the rules a deployment would carry and stops; `--check`
 * re-derives the venue's order hash from the chain and compares it with the
 * profile. Neither needs the service, and neither spends anything.
 *
 * Needs the service running, pointed at the same network:
 *   just -f off-chain/Justfile serve
 */

import {
  devnetFunder,
  makeProvider,
  NETWORK_NAME,
  ON_DEVNET,
  STORE_URL_DISPLAY
} from "../lib/devnet.js";
import {
  describeError
} from "../../src/flows/chain.js";
import {
  recipientAddresses
} from "../../src/flows/deploy.js";
import { recordFor, treasuryKeys, writeEnv } from "../lib/treasury-env.js";
import { venueProfile, verifyVenue, type VenueProfile } from "../../src/flows/venues.js";

const SERVICE = (
  process.env.DEPLOY_URL ??
  `http://localhost:${process.env.DEPLOY_PORT ?? process.env.PORT ?? 8787}`
).replace(/\/+$/, "");

/**
 * How long to wait for the service to answer. Generous on purpose: a real
 * preprod deployment submits ~ten transactions sequentially while the service
 * waits for each to be *readable* off a chain whose blocks are ~20 s apart, and
 * Blockfrost caches the reads. The first real run took over five minutes, so a
 * tighter budget abandons a deployment that is still progressing.
 */
const TIMEOUT_MS = 1_200_000;

const force = process.argv.includes("--force");
const dry = process.argv.includes("--dry");
const check = process.argv.includes("--check");

/** The value after a flag, or undefined when the flag is absent. */
function valueOf(flag: string): string | undefined {
  const at = process.argv.indexOf(flag);
  if (at === -1) return undefined;
  const raw = process.argv[at + 1];
  if (raw === undefined || raw.startsWith("--")) {
    throw new Error(`${flag} wants a value, got nothing`);
  }
  return raw;
}

/** Every value given to a repeatable flag, in order. */
function valuesOf(flag: string): string[] {
  const values: string[] = [];
  for (let at = 0; at < process.argv.length; at += 1) {
    if (process.argv[at] !== flag) continue;
    const raw = process.argv[at + 1];
    if (raw === undefined || raw.startsWith("--")) {
      throw new Error(`${flag} wants a value, got nothing`);
    }
    values.push(raw);
  }
  return values;
}

const venueId = valueOf("--venue");
/** The pool's units, for the asset allow-list: what the treasury may hold/pay. */
const poolAssets = valuesOf("--pool-asset");
const poolCap = Number.parseInt(valueOf("--pool-cap") ?? "1000000", 10);
const venue: VenueProfile | undefined =
  venueId === undefined ? undefined : venueProfile(venueId);

/** One deployment as the service reports it - every field checked, not assumed. */
interface DaoRecord {
  id: string;
  txId: string;
  network: string;
  addresses: Record<string, string>;
}

/**
 * A JSON object, or null. The service's answers are a network boundary, so they
 * are narrowed before anything is read off them; `Record<string, unknown>` is
 * the narrowest honest type for an object whose shape is not yet checked.
 */
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** One deployment, or null when the answer is not shaped like one. */
function asDao(value: unknown): DaoRecord | null {
  const fields = asRecord(value);
  const addresses = fields === null ? null : asRecord(fields.addresses);
  if (fields === null || addresses === null) return null;
  const { id, txId, network } = fields;
  if (typeof id !== "string" || typeof txId !== "string" || typeof network !== "string") {
    return null;
  }
  const named: Record<string, string> = {};
  for (const [role, address] of Object.entries(addresses)) {
    if (typeof address !== "string") return null;
    named[role] = address;
  }
  return { id, txId, network, addresses: named };
}

async function call(
  path: string,
  init?: { method?: string; body?: unknown },
): Promise<{ status: number; json: unknown }> {
  let res: Response;
  try {
    res = await fetch(`${SERVICE}${path}`, {
      method: init?.method ?? "GET",
      headers: init?.body === undefined ? {} : { "Content-Type": "application/json" },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(
      `the deployment service is not answering at ${SERVICE} ` +
        `(${describeError(err)}). Start it with ` +
        `\`just -f off-chain/Justfile serve\`, and check it is pointed at ` +
        `${NETWORK_NAME} (it prints the network on startup).`,
    );
  }
  const text = await res.text();
  let json: unknown = text;
  try {
    json = JSON.parse(text);
  } catch {
    // leave it as text; the caller reports it verbatim
  }
  return { status: res.status, json };
}

/** The network the service is pointed at, refused when it cannot say. */
async function serviceNetwork(): Promise<string> {
  const { status, json } = await call("/api/network");
  const network = status === 200 ? asRecord(json)?.network : undefined;
  if (typeof network !== "string") {
    throw new Error(
      `the service at ${SERVICE} answered ${status} for /api/network` +
        `${status === 200 ? " without naming a network" : ""}; it may be an ` +
        `older build. Restart it with \`just -f off-chain/Justfile serve\`.`,
    );
  }
  return network;
}

/** The deployments the service holds, refused when the answer is not a list. */
async function serviceDaos(): Promise<DaoRecord[]> {
  const { status, json } = await call("/api/daos");
  const daos = status === 200 ? asRecord(json)?.daos : undefined;
  if (!Array.isArray(daos)) {
    throw new Error(`GET ${SERVICE}/api/daos answered ${status} without a list`);
  }
  return daos.map((entry) => asDao(entry)).filter((entry): entry is DaoRecord => entry !== null);
}

/** Why a request failed, as the service described it. */
function failureText(json: unknown): string {
  const failure = asRecord(json);
  const error = failure?.error;
  const detail = failure?.detail;
  return (
    `${typeof error === "string" ? `: ${error}` : ""}` +
    `${typeof detail === "string" ? `\n  ${detail}` : ""}`
  );
}

/**
 * Report that a record was written to `../.env`. The service does the writing
 * (it survives a client timeout); this only says so, and rewrites the same
 * values so a run that deployed nothing still refreshes the record.
 */
function persist(record: DaoRecord, funder: string): void {
  try {
    writeEnv(treasuryKeys(record, funder));
    console.log(`\nwritten to ../.env:`);
    for (const key of Object.keys(treasuryKeys(record, funder))) console.log(`  ${key}`);
  } catch (err) {
    console.error(`\ncould not write ../.env: ${describeError(err)}`);
  }
}

function report(record: DaoRecord): void {
  console.log(`  id:      ${record.id}`);
  console.log(`  tx:      ${record.txId}`);
  console.log(`  network: ${record.network}`);
  for (const [role, address] of Object.entries(record.addresses)) {
    console.log(`  ${role.padEnd(8)} ${address}`);
  }
  console.log(`  open:    http://localhost:5173/dao/${record.id}`);
}

/**
 * The treasury `../.env` records, or null when there is not a whole one there.
 * Read back rather than trusted: a half-written key must not be reported as a
 * deployment. A record from another network is not this network's treasury, so
 * the network key has to match.
 */
function recordedTreasury(): DaoRecord | null {
  const record = recordFor(NETWORK_NAME);
  if (record === null || record.network !== NETWORK_NAME) return null;
  return {
    id: record.id,
    txId: record.txId,
    network: record.network,
    addresses: record.addresses,
  };
}

/**
 * The bounds a deployment is built with, given the funder's key.
 *
 * The operator's own key is always a recipient: it is what the service-fee
 * output pays and where the wallet's own change goes, and a strict allow-list
 * has to admit both. `--venue` adds the venue's order script beside it, which
 * is the address a liquidity supply and a liquidity exit are both paid to.
 */
function deploymentConfig(funderKeyHash: string): Record<string, unknown> {
  return {
    threshold: 1,
    operators: [funderKeyHash],
    recipients:
      venue === undefined ? [funderKeyHash] : [venue.orderScriptHash, funderKeyHash],
    adaCap: 50_000_000,
    assets: poolAssets.map((unit) => ({ unit, cap: poolCap })),
    feeBps: 200,
    feeBeneficiary: funderKeyHash,
    applyDelaySecs: 300,
  };
}

/** The rules a deployment would carry, without deploying anything. */
function reportPlan(config: Record<string, unknown>, funderAddress: string): void {
  console.log("\n--dry: nothing was deployed. The rules this deployment would carry:");
  console.log(`  operator:  ${funderAddress}`);
  console.log(`  recipients (the only addresses the treasury may pay):`);
  for (const address of recipientAddresses(config.recipients as string[])) {
    console.log(`    ${address}`);
  }
  if (venue !== undefined) {
    console.log(
      `  venue:     ${venue.id} - the first address above is its order script's, ` +
        `where a supply and an exit are both paid`,
    );
    console.log(`             source: ${venue.source}`);
    console.log(`             ${venue.note}`);
  }
  const assets = config.assets as { unit: string; cap: number }[];
  console.log(
    assets.length === 0
      ? "  assets:    none - the treasury may only hold ADA"
      : `  assets (the only tokens it may hold or pay):`,
  );
  for (const asset of assets) console.log(`    ${asset.unit}  cap ${asset.cap} per epoch`);
  console.log(`  ADA cap:   ${Number(config.adaCap) / 1e6} ADA per epoch`);
}

async function main(): Promise<void> {
  console.log(`network to set up: ${NETWORK_NAME}${ON_DEVNET ? " (local devnet)" : ""}`);
  console.log(`chain:             ${STORE_URL_DISPLAY}`);
  console.log(`service:           ${SERVICE}`);

  const provider = makeProvider();
  if (venue !== undefined && venue.network !== NETWORK_NAME) {
    throw new Error(
      `venue "${venue.id}" is on ${venue.network}, but this machine is ` +
        `configured for ${NETWORK_NAME}`,
    );
  }

  // Read-only: re-derive the venue's order hash from the chain it publishes its
  // reference UTxO on, so the profile cannot quietly drift from the venue.
  if (check) {
    if (venue === undefined) throw new Error("--check wants --venue <id>");
    const result = await verifyVenue(provider, venue);
    console.log(`\nvenue ${venue.id}: order script`);
    console.log(`  profile: ${venue.orderScriptHash}`);
    console.log(
      `  chain:   ${result.derived}  (hashed from ${venue.orderReference.txHash}#${venue.orderReference.index})`,
    );
    if (!result.matches) {
      throw new Error(
        "the venue's on-chain order script no longer hashes to the profile's " +
          "constant - update scripts/venue/venues.ts",
      );
    }
    console.log("  ✓ the venue's own reference UTxO carries exactly that script");
    return;
  }

  if (dry) {
    const funder = await devnetFunder(provider, 0n);
    console.log(`\nfunder:  ${funder.address}`);
    reportPlan(deploymentConfig(funder.keyHash), funder.address);
    return;
  }

  const service = await serviceNetwork();
  if (service !== NETWORK_NAME) {
    throw new Error(
      `the service is deploying to ${service} but this machine is configured ` +
        `for ${NETWORK_NAME}. Set the same INDEXER_URL/CARDANO_NETWORK it has, ` +
        `or restart it here.`,
    );
  }

  const existing = await serviceDaos();
  if (existing.length > 0 && !force) {
    console.log(
      `\n${existing.length} DAO(s) already on ${NETWORK_NAME} - nothing deployed.`,
    );
    for (const record of existing) report(record);
    const funder = await devnetFunder(makeProvider(), 0n);
    // Keep the record current even when this run deploys nothing: the service's
    // answer is the same deployment, so writing it again is idempotent.
    persist(existing[0], funder.address);
    console.log("\n(Pass --force to deploy another one anyway.)");
    return;
  }

  // Nothing in the store, but `../.env` may already name a treasury this
  // machine deployed earlier - a restarted service keeps its store, but a
  // cleared or swapped one does not. Deploying again would spend real ADA for
  // something that exists, so say what is on record instead.
  const recorded = recordedTreasury();
  if (recorded !== null && !force) {
    console.log(`\nno DAO in the service's store, but ../.env records one:`);
    report(recorded);
    console.log(
      `\nIt was deployed by an earlier run, so nothing was deployed again. ` +
        `Pass --force to deploy a second anyway, or start the service that ` +
        `deployed it if you want it listed at ${SERVICE}.`,
    );
    return;
  }

  // The operator and the fee beneficiary: the funding wallet itself. This also
  // checks the wallet is funded before anything spends, and says what a
  // deployment needs when it is not.
  const funder = await devnetFunder(makeProvider());
  console.log(`\nfunder:  ${funder.address}`);

  const config = deploymentConfig(funder.keyHash);
  console.log(
    "\nconfig: 1-of-1 operator (the funder's own key), 50 ADA per epoch, " +
      "200 bps fee to the funder, 300 s apply delay, " +
      (venue === undefined
        ? "no asset bounds"
        : `${poolAssets.length} asset bound(s), the ${venue.id} order script as ` +
          `the only venue`) +
      "\ndeploying: ~ten sequential transactions, this takes a minute or two...",
  );

  const created = await call("/api/daos", { method: "POST", body: config });
  if (created.status !== 201) {
    throw new Error(
      `the service answered ${created.status}${failureText(created.json)}`,
    );
  }
  const record = asDao(created.json);
  if (record === null) {
    throw new Error(
      `the service answered 201 but its answer is not a deployment I can read: ` +
        `${JSON.stringify(created.json).slice(0, 200)}`,
    );
  }

  console.log(`\ndeployed on ${NETWORK_NAME}:`);
  report(record);
  persist(record, funder.address);
}

main().catch((err) => {
  console.error(`\nsetup failed: ${describeError(err)}`);
  process.exitCode = 1;
});
