/**
 * Persisting a deployment into `../.env`.
 *
 * A deployment is the one thing here that costs real ADA and minutes, so what it
 * established - the DAO's id, the transaction that minted it, and every address
 * it deployed to - has to outlive the run that produced it. Otherwise a later
 * session, or a client that timed out before the service finished, has only the
 * chain to go on and no way to find the treasury again.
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

/** The keys a deployment writes, as `name -> value`. */
export function treasuryKeys(
  record: {
    id: string;
    txId: string;
    network: string;
    addresses: object;
  },
  funder: string,
): Record<string, string> {
  const keys: Record<string, string> = {
    TREASURY_DAO_ID: record.id,
    TREASURY_DAO_TX: record.txId,
    TREASURY_DAO_NETWORK: record.network,
    TREASURY_FUNDER_ADDRESS: funder,
  };
  for (const [role, address] of Object.entries(record.addresses)) {
    if (typeof address === "string") {
      keys[`TREASURY_ADDRESS_${role.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`] = address;
    }
  }
  return keys;
}

/** Write `updates` into `../.env`, leaving every other line untouched. */
export function writeEnv(updates: Record<string, string>): void {
  const existing = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, "utf8") : "";
  const out: string[] = [];
  const written = new Set<string>();
  for (const line of existing.split("\n")) {
    const key = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1];
    if (key !== undefined && key in updates) {
      out.push(`${key}=${updates[key]}`);
      written.add(key);
      continue;
    }
    out.push(line);
  }
  const missing = Object.keys(updates).filter((key) => !written.has(key));
  if (missing.length > 0) {
    out.push("", "# The treasury a deployment produced - reused, not redeployed.");
    for (const key of missing) out.push(`${key}=${updates[key]}`);
  }
  writeFileSync(ENV_PATH, out.join("\n"));
}

/** Every `TREASURY_*` value in `../.env`, keyed by name. */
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
