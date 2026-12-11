/**
 * The devnet connection seam — the one place in the UI that names a real chain.
 *
 * Everything else in the UI is a mock (`src/mock/*`): the numbers are hand-written
 * and read from nothing, and every page says so. The `/wallet` page is the single
 * exception and it labels itself as one. It reads a real balance from a local Yaci
 * DevKit devnet through the same indexer the off-chain scripts use — see
 * `off-chain/scripts/lib/devnet.ts`, whose `makeProvider()` this mirrors.
 *
 * Nothing in this module imports MeshJS, so the mock pages never pay for it.
 */

/** Yaci Store's Blockfrost-compatible API — the default matches `.env`'s `INDEXER_URL`. */
export const INDEXER_URL: string =
  import.meta.env.VITE_INDEXER_URL ?? "http://localhost:8080/api/v1/";

/** Yaci DevKit's faucet/top-up admin API — the default matches `.env`'s `YACI_ADMIN_URL`. */
export const YACI_ADMIN_URL: string =
  import.meta.env.VITE_YACI_ADMIN_URL ?? "http://localhost:10000";

/**
 * The devnet's standard throwaway mnemonic. Yaci DevKit derives its prefunded
 * `Default Addresses` from it and prints the phrase on startup; the running
 * instance records that exact phrase in `devnet/.yaci-devnet.log` (the
 * `Default Addresses` block), where it derives to that block's `Address #0`
 * (`addr_test1qryvgass…48uhex`, `m/1852'/1815'/0'/0/0`). It is a public devnet
 * seed, never a real one, and it funds nothing outside this local chain.
 */
export const DEVNET_MNEMONIC: string[] = (
  import.meta.env.VITE_DEVNET_MNEMONIC ??
  "test test test test test test test test test test test test test test test test test test test test test test test sauce"
)
  .trim()
  .split(/\s+/);

/** The network id the devnet runs on (0 = testnet). */
export const DEVNET_NETWORK_ID = 0;

/** The devnet path's network, from the devnet's own network id. */
export function networkName(id: number): string {
  if (id === 0) return "testnet (network id 0)";
  if (id === 1) return "mainnet (network id 1)";
  return `network ${id}`;
}

/**
 * The CIP-30 path's network, from the wallet's own network id. CIP-30 reports only
 * 1 (mainnet) or 0 (a testnet); Lace on preprod and Lace on preview both answer 0,
 * the same id the local devnet uses, so the id alone cannot say which testnet this
 * is. This names what the id does say and stops there — a wallet on preprod is
 * never labelled as the local devnet.
 */
export function walletNetworkName(id: number): string {
  if (id === 1) return "mainnet (network id 1)";
  if (id === 0) return "testnet — preprod or preview (network id 0)";
  return `network ${id}`;
}

/** A CIP-30 wallet the browser exposes, under the name the extension publishes. */
export type Cip30Wallet = { key: string; name: string };

/**
 * The CIP-30 wallets the browser exposes right now, if any. A pure `window.cardano`
 * probe — no MeshJS import — so the affordance can be shown (or not) without
 * downloading the Mesh bundle. Each entry carries the extension's own `name` (CIP-30
 * requires one), falling back to the key it is registered under.
 */
export function cip30Wallets(): Cip30Wallet[] {
  // `window.cardano` is not in the DOM lib: it is whatever the extensions injected.
  const cardano: unknown = (globalThis as { cardano?: unknown }).cardano;
  if (cardano === null || typeof cardano !== "object") return [];
  const found: Cip30Wallet[] = [];
  for (const [key, entry] of Object.entries(cardano)) {
    if (entry === null || typeof entry !== "object") continue;
    if (!("enable" in entry) || typeof entry.enable !== "function") continue;
    const name =
      "name" in entry && typeof entry.name === "string" && entry.name.length > 0 ? entry.name : key;
    found.push({ key, name });
  }
  return found;
}

/** Lace first when it is there — the wallet this page is built around. */
export function preferredCip30Wallet(wallets: Cip30Wallet[]): Cip30Wallet | undefined {
  return wallets.find((w) => w.key === "lace") ?? wallets[0];
}

/** Where to get a CIP-30 wallet, named when the browser exposes none. */
export const CIP30_INSTALL_URL = "https://www.lace.io/";

/** `addr_test1qryvgass…48uhex` — enough to recognise, not enough to misread as whole. */
export function truncateAddress(address: string): string {
  return address.length <= 24 ? address : `${address.slice(0, 14)}…${address.slice(-6)}`;
}
