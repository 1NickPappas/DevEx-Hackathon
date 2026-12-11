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

/** A network id as words, honest about anything unexpected. */
export function networkName(id: number): string {
  if (id === 0) return "testnet (network id 0)";
  if (id === 1) return "mainnet (network id 1)";
  return `network id ${id}`;
}

/**
 * The CIP-30 extensions the browser exposes right now, if any. A pure
 * `window.cardano` probe — no MeshJS import — so the affordance can be shown (or
 * not) without downloading the Mesh bundle. Usually empty: the devnet's injected
 * wallet (`window.cardano.yacidevkit`) only appears once its wallet SDK script is
 * loaded into the page.
 */
export function cip30WalletNames(): string[] {
  const cardano = (globalThis as { cardano?: unknown }).cardano;
  if (cardano === null || typeof cardano !== "object") return [];
  return Object.entries(cardano)
    .filter(([, entry]) => {
      const enable = (entry as { enable?: unknown } | null)?.enable;
      return typeof enable === "function";
    })
    .map(([key]) => key);
}

/** `addr_test1qryvgass…48uhex` — enough to recognise, not enough to misread as whole. */
export function truncateAddress(address: string): string {
  return address.length <= 24 ? address : `${address.slice(0, 14)}…${address.slice(-6)}`;
}
