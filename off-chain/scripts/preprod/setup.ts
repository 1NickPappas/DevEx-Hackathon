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
 * Needs the service running, pointed at the same network:
 *   just -f off-chain/Justfile serve
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  describeError,
  devnetFunder,
  makeProvider,
  NETWORK_NAME,
  ON_DEVNET,
  STORE_URL_DISPLAY,
} from "../lib/devnet.js";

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

function report(record: DaoRecord): void {
  console.log(`  id:      ${record.id}`);
  console.log(`  tx:      ${record.txId}`);
  console.log(`  network: ${record.network}`);
  for (const [role, address] of Object.entries(record.addresses)) {
    console.log(`  ${role.padEnd(8)} ${address}`);
  }
  console.log(`  open:    http://localhost:5173/dao/${record.id}`);
}

/** The `../.env` file every component shares. */
const ENV_PATH = resolve(process.cwd(), "..", ".env");

/**
 * Write what the deployment established into `../.env`, so a later session can
 * use the treasury - read its addresses, open it, operate it - without
 * deploying again. A deployment is the one thing here that costs real ADA and
 * minutes, so its *result* outlives the run that produced it.
 *
 * Keys are replaced in place and appended when missing; every other line, and
 * its comments, are left exactly as they were (the same contract
 * `devnet/scripts/set-env.mjs` keeps for the devnet's keys).
 */
function persist(record: DaoRecord, funder: string): void {
  const updates: Record<string, string> = {
    TREASURY_DAO_ID: record.id,
    TREASURY_DAO_TX: record.txId,
    TREASURY_DAO_NETWORK: record.network,
    TREASURY_FUNDER_ADDRESS: funder,
  };
  for (const [role, address] of Object.entries(record.addresses)) {
    updates[`TREASURY_ADDRESS_${role.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`] = address;
  }

  const existing = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, "utf8") : "";
  const out: string[] = [];
  const written = new Set<string>();
  for (const line of existing.split("\n")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line);
    const key = match?.[1];
    if (key !== undefined && key in updates) {
      out.push(`${key}=${updates[key]}`);
      written.add(key);
      continue;
    }
    out.push(line);
  }
  const missing = Object.keys(updates).filter((key) => !written.has(key));
  if (missing.length > 0) {
    out.push("", "# The treasury `preprod-setup` deployed - reused, not redeployed.");
    for (const key of missing) out.push(`${key}=${updates[key]}`);
  }
  writeFileSync(ENV_PATH, out.join("\n"));

  console.log(`\nwritten to ${ENV_PATH}:`);
  for (const key of Object.keys(updates)) console.log(`  ${key}`);
}

/**
 * The treasury `persist` wrote to `../.env`, or null when there is not a whole
 * one there. It is read back rather than trusted: a half-written record (a key
 * deleted by hand, an interrupted write) must not be reported as a deployment.
 *
 * A record made on another network is not this network's treasury, so the
 * network key has to match before anything is reported.
 */
function recordedTreasury(): DaoRecord | null {
  if (!existsSync(ENV_PATH)) return null;
  const values = new Map<string, string>();
  for (const line of readFileSync(ENV_PATH, "utf8").split("\n")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      values.set(match[1], match[2].trim());
    }
  }

  const id = values.get("TREASURY_DAO_ID");
  const txId = values.get("TREASURY_DAO_TX");
  const network = values.get("TREASURY_DAO_NETWORK");
  if (id === undefined || id === "" || txId === undefined || txId === "") return null;
  if (network === undefined || network !== NETWORK_NAME) return null;

  const addresses: Record<string, string> = {};
  for (const [key, value] of values) {
    const role = /^TREASURY_ADDRESS_(.+)$/.exec(key)?.[1];
    if (role !== undefined && value !== "") {
      addresses[role.toLowerCase().replace(/_/g, " ")] = value;
    }
  }
  return { id, txId, network, addresses };
}

async function main(): Promise<void> {
  console.log(`network to set up: ${NETWORK_NAME}${ON_DEVNET ? " (local devnet)" : ""}`);
  console.log(`chain:             ${STORE_URL_DISPLAY}`);
  console.log(`service:           ${SERVICE}`);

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

  const config = {
    threshold: 1,
    operators: [funder.keyHash],
    recipients: [funder.keyHash],
    adaCap: 50_000_000,
    assets: [],
    feeBps: 200,
    feeBeneficiary: funder.keyHash,
    applyDelaySecs: 300,
  };
  console.log(
    "\nconfig: 1-of-1 operator (the funder's own key), 50 ADA per epoch, " +
      "200 bps fee to the funder, 300 s apply delay, no asset bounds\n" +
      "deploying: ~ten sequential transactions, this takes a minute or two...",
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
