/**
 * Harness setup: when the configured devnet does not answer, clear
 * `INDEXER_URL` before any test module loads, so every devnet test takes its
 * skip path. Without this, `src/contract.integration.test.ts` treats a
 * non-empty but dead URL as live and blocks on it.
 */
import { devnetReachable } from "./devnet.js";

if (!(await devnetReachable())) {
  process.env.INDEXER_URL = "";
}
