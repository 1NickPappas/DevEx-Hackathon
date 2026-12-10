/**
 * Devnet reachability probe for the treasury flow tests.
 *
 * The devnet lifecycle publishes `INDEXER_URL` to the repo's `../.env`; the
 * flows themselves default to `http://localhost:8080/api/v1/`. A test file
 * imports this module before the flow, so the environment is loaded before
 * `scripts/lib/devnet.ts` reads it.
 */
import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

/**
 * The indexer endpoint. Unset falls back to the devnet default (what the flows
 * use); an explicitly empty value means "no devnet configured", so the guard
 * skips instead of probing a URL the caller deliberately cleared.
 */
const configured = process.env.INDEXER_URL;
export const INDEXER_URL =
  configured === undefined
    ? "http://localhost:8080/api/v1/"
    : configured.trim();

/**
 * True when the indexer answers. Any HTTP response proves a devnet endpoint is
 * listening; a refused connection or timeout is the no-devnet case.
 */
export async function devnetReachable(timeoutMs = 3_000): Promise<boolean> {
  if (INDEXER_URL === "") return false;
  const base = INDEXER_URL.endsWith("/") ? INDEXER_URL : `${INDEXER_URL}/`;
  try {
    const res = await fetch(`${base}genesis`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}
