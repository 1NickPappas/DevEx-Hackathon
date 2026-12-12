/**
 * Persisting a deployment into `../.env`.
 *
 * A deployment is the one thing here that costs real ADA and minutes, so what it
 * established - the DAO's id, the transaction that minted it, and every address
 * it deployed to - has to outlive the run that produced it. Otherwise a later
 * session, or a client that timed out before the service finished, has only the
 * chain to go on and no way to find the treasury again.
 *
 * **One record per network.** The same `.env` is the seam for both chains (the
 * devnet on this machine, preprod when `INDEXER_URL` is blank), and the two
 * deployments are different DAOs at the same key - so writing one over the other
 * would silently lose a record for a deployment that is still on-chain. Every key
 * is therefore written under the network's own prefix (`TREASURY_PREPROD_DAO_ID`,
 * `TREASURY_LOCAL_DEVNET_DAO_ID`), and a reader selects the block for the
 * network it is talking to (`recordFor`). A boot on one network can then never
 * touch the other's record.
 *
 * This is deliberately its own module because **the service writes it, not the
 * client**: the service is the process that owns the deployment and keeps
 * running when a client's request times out. The setup script reads it back.
 *
 * Keys are replaced in place and appended when missing; every other line, and
 * its comments, are left exactly as they were - the same contract
 * `devnet/scripts/set-env.mjs` keeps for the devnet's keys.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The shared `../.env`, resolved from this module rather than the cwd. */
export const ENV_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  ".env",
);

/**
 * The key prefix one network's record is written under: the network name,
 * upper-cased, with every run of non-alphanumerics as one underscore. So
 * `local-devnet` becomes `TREASURY_LOCAL_DEVNET_` and `preprod` becomes
 * `TREASURY_PREPROD_`.
 */
export function recordPrefix(network: string, section = ""): string {
  return `TREASURY_${network.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_${section}`;
}

/**
 * The keys a deployment writes, as `name -> value`, prefixed by its network and
 * section (`SECOND_` for the second community, empty for the flagship).
 */
export function treasuryKeys(
  record: {
    id: string;
    txId: string;
    network: string;
    addresses: object;
  },
  funder: string,
  section = "",
): Record<string, string> {
  const prefix = recordPrefix(record.network, section);
  const keys: Record<string, string> = {
    [`${prefix}DAO_ID`]: record.id,
    [`${prefix}DAO_TX`]: record.txId,
    [`${prefix}DAO_NETWORK`]: record.network,
    [`${prefix}FUNDER_ADDRESS`]: funder,
  };
  for (const [role, address] of Object.entries(record.addresses)) {
    if (typeof address === "string") {
      keys[`${prefix}ADDRESS_${role.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`] = address;
    }
  }
  return keys;
}

/** One network's record, as read back from `../.env`. */
export interface RecordedTreasury {
  id: string;
  txId: string;
  network: string;
  funder: string | undefined;
  /** Address role (lower case, spaces for underscores) -> bech32 address. */
  addresses: Record<string, string>;
}

/**
 * One network's record from a parsed `.env`, or null when there is not a whole
 * one for that network. Read back rather than trusted: a half-written key must
 * not be reported as a deployment.
 */
export function recordFor(
  network: string,
  values: Map<string, string> = readEnv(),
  section = "",
): RecordedTreasury | null {
  const prefix = recordPrefix(network, section);
  const id = values.get(`${prefix}DAO_ID`);
  const txId = values.get(`${prefix}DAO_TX`);
  if (id === undefined || id === "" || txId === undefined || txId === "") return null;

  const addresses: Record<string, string> = {};
  for (const [key, value] of values) {
    const role = new RegExp(`^${prefix}ADDRESS_(.+)$`).exec(key)?.[1];
    if (role !== undefined && value !== "") {
      addresses[role.toLowerCase().replace(/_/g, " ")] = value;
    }
  }
  return {
    id,
    txId,
    network: values.get(`${prefix}DAO_NETWORK`) ?? network,
    funder: values.get(`${prefix}FUNDER_ADDRESS`),
    addresses,
  };
}

/**
 * The bare key names the pre-per-network format wrote. Listed explicitly rather
 * than pattern-matched loosely: a scoped key (`TREASURY_PREPROD_DAO_ID`) must
 * never be mistaken for a legacy one, and the role segment of an address is the
 * only free-form part.
 */
const LEGACY_KEYS: RegExp[] = [
  /^TREASURY_DAO_(ID|TX|NETWORK)$/,
  /^TREASURY_FUNDER_ADDRESS$/,
  /^TREASURY_OPERATORS$/,
  /^TREASURY_DEMO_OPERATOR_MNEMONIC$/,
  /^TREASURY_ADDRESS_[A-Z0-9_]+$/,
  /^TREASURY_SECOND_(DAO_(ID|TX|NETWORK)|FUNDER_ADDRESS|OPERATORS|DEMO_OPERATOR_MNEMONIC)$/,
  /^TREASURY_SECOND_ADDRESS_[A-Z0-9_]+$/,
];

/** A bare (`TREASURY_*`) record from the pre-per-network format, if present. */
function legacyRecord(existing: string): {
  network: string;
  keys: [string, string][];
} | null {
  const entries: [string, string][] = [];
  let network: string | undefined;
  for (const line of existing.split("\n")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match?.[1] === undefined || match[2] === undefined) continue;
    if (!LEGACY_KEYS.some((pattern) => pattern.test(match[1]!))) continue;
    if (match[1] === "TREASURY_DAO_NETWORK") network = match[2].trim();
    entries.push([match[1], match[2]]);
  }
  if (network === undefined || network === "") return null;
  return { network, keys: entries };
}

/** The scoped spelling of a bare `TREASURY_*` key, for the legacy migration. */
function scoped(bare: string, network: string): string {
  const prefix = recordPrefix(network);
  return `${prefix}${bare.slice("TREASURY_".length)}`;
}

/**
 * Write `updates` into `../.env`, leaving every other line untouched.
 *
 * A record written before the per-network prefixes existed (a bare
 * `TREASURY_DAO_NETWORK` and its neighbours) is migrated into its own network's
 * block first - so the older format is not left behind as a second, stale
 * spelling of the same deployment - and the bare keys are dropped.
 */
export function writeEnv(
  updates: Record<string, string>,
  /** A comment line to put above a key the first time it is appended. */
  comments: Record<string, string> = {},
): void {
  const existing = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, "utf8") : "";
  const legacy = legacyRecord(existing);
  const migration: Record<string, string> = {};
  const removed = new Set<string>();
  if (legacy !== null) {
    for (const [key, value] of legacy.keys) {
      migration[scoped(key, legacy.network)] = value;
      removed.add(key);
    }
  }
  const merged = { ...migration, ...updates };

  const out: string[] = [];
  const written = new Set<string>();
  for (const line of existing.split("\n")) {
    const key = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1];
    if (key !== undefined && removed.has(key)) continue;
    if (key !== undefined && key in merged) {
      out.push(`${key}=${merged[key]}`);
      written.add(key);
      continue;
    }
    out.push(line);
  }
  const missing = Object.keys(merged).filter((key) => !written.has(key));
  if (missing.length > 0) {
    const defaultComment = [
      "# The treasury a deployment produced - reused, not redeployed.",
      "# One block per network: the devnet and preprod deployments are different",
      "# DAOs at the same keys, so each is written under its own prefix.",
    ].join("\n");
    let last = "";
    for (const key of missing) {
      const comment = comments[key] ?? defaultComment;
      if (comment !== last) out.push("", comment);
      last = comment;
      out.push(`${key}=${merged[key]}`);
    }
  }
  writeFileSync(ENV_PATH, out.join("\n"));
}

/** Every value in `../.env`, keyed by name. */
export function readEnv(): Map<string, string> {
  const values = new Map<string, string>();
  if (!existsSync(ENV_PATH)) return values;
  for (const line of readFileSync(ENV_PATH, "utf8").split("\n")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      values.set(match[1], match[2].trim());
    }
  }
  return values;
}
