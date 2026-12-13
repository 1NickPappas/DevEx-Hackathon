/**
 * The read itself. The only module in the UI that imports `@meshsdk/core`, and it
 * is loaded on demand (`await import("@/lib/mesh-read")` from `wallet-context.tsx`)
 * so that Vite puts MeshJS in its own chunk and the mock pages never download it.
 * A static import cannot do the job: the module specifier is fixed, but *when* it
 * loads must be deferred to after a user action, which only a dynamic import
 * expresses to the bundler.
 *
 * It follows `off-chain/scripts/lib/devnet.ts` (`makeProvider()`): the same
 * `YaciProvider` pointed at the same indexer, the same `MeshWallet` built from the
 * devnet's standard throwaway mnemonic. It reads only — no `signTx`, no submit, no
 * `MeshTxBuilder`. The off-chain patch around cost models and 2xx submits exists to
 * *build* transactions; a balance read needs neither, so the provider is used plain.
 *
 * One thing the patch does not cover, and this module must: as of `@meshsdk/provider`
 * 1.9.2, `YaciProvider.fetchAddressUTxOs` catches a failed request and answers `[]`
 * (and `fetchAddressAssets` answers `{}`) — the same value a genuinely empty wallet
 * produces. An unreachable devnet would therefore come back as "0 ADA", which is
 * exactly the fabricated number this page must never show. So the indexer is also
 * asked directly with `fetch`, which does not swallow: that call fails loudly and
 * names the endpoint, and its answer is used to check the MeshJS read rather than
 * trust it.
 *
 * Everything is pinned to the Mesh version the off-chain pins: `@meshsdk/core` 2.0.1.
 */
import {
  BrowserWallet,
  deserializeAddress,
  MeshWallet,
  YaciProvider,
  type Asset,
} from "@meshsdk/core";

import { DEVNET_MNEMONIC, DEVNET_NETWORK_ID, INDEXER_URL, YACI_ADMIN_URL } from "@/lib/devnet";

export type WalletRead = {
  /** The bech32 address the balance belongs to. */
  address: string;
  networkId: number;
  /** Lovelace plus any native tokens, exactly as read. */
  balance: Asset[];
  /** How the number was obtained, stated for the screen to repeat verbatim. */
  source: string;
  /** The exact endpoint (or extension) it came from. */
  endpoint: string;
  via: "devnet-mnemonic" | "cip30";
  /**
   * The payment key hash of `address`. A treasury authorises a step by the key
   * hash that signs it, so this is the wallet's identity in a treasury's operator
   * set — and what decides whether a write step may be offered at all.
   */
  keyHash: string;
  /**
   * The CIP-30 key this read came from (`window.cardano.<key>`), on that path
   * only. It is what a later write step re-enables to sign, so the wallet the
   * visitor approved is the wallet that signs.
   */
  walletKey?: string;
};

/** The most informative message an error carries (axios bodies, `Error.message`, …). */
export function describeError(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) {
    // axios hangs the HTTP body off `response.data`; `Error` does not model it.
    const axiosError = err as { response?: { data?: unknown } };
    const body: unknown = axiosError.response?.data;
    if (body !== undefined) return typeof body === "string" ? body : JSON.stringify(body);
    return err.message;
  }
  if (err !== null && typeof err === "object" && "message" in err) return String(err.message);
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** The one field of a Blockfrost UTxO this module sums. */
type IndexerUtxo = { amount?: { unit?: string; quantity?: string }[] };

/**
 * Ask the indexer for the address's UTxOs and total them. Unlike the MeshJS
 * provider, `fetch` does not swallow a failed request, so a devnet that is not
 * running fails here — with the URL in the message.
 */
async function readIndexerAmounts(address: string): Promise<Map<string, bigint>> {
  const url = `${INDEXER_URL}addresses/${address}/utxos`;
  let utxos: unknown;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    utxos = await res.json();
  } catch (err) {
    throw new Error(
      `the devnet indexer at ${INDEXER_URL} could not be read (GET ${url}): ${describeError(err)}`,
    );
  }
  if (!Array.isArray(utxos)) {
    throw new Error(
      `the devnet indexer at ${INDEXER_URL} answered GET ${url} with something that is not a UTxO list`,
    );
  }
  // `Array.isArray` only proves "an array"; this is the shape read out of it.
  const list = utxos as IndexerUtxo[];
  const amounts = new Map<string, bigint>();
  for (const utxo of list) {
    for (const amount of utxo.amount ?? []) {
      const { unit, quantity } = amount;
      if (typeof unit !== "string" || typeof quantity !== "string") continue;
      amounts.set(unit, (amounts.get(unit) ?? 0n) + BigInt(quantity));
    }
  }
  return amounts;
}

/** Two totals agree only when they name the same units with the same quantities. */
function sameAmounts(a: Map<string, bigint>, b: Map<string, bigint>): boolean {
  if (a.size !== b.size) return false;
  for (const [unit, quantity] of a) {
    if (b.get(unit) !== quantity) return false;
  }
  return true;
}

/** A total as one short, readable clause for an error message. */
function describeAmounts(amounts: Map<string, bigint>): string {
  if (amounts.size === 0) return "nothing";
  return [...amounts].map(([unit, quantity]) => `${quantity} ${unit}`).join(", ");
}

/**
 * Derive the devnet's standard throwaway address and read its balance from the
 * local indexer. Fails loudly, with the endpoint named, when the devnet is not
 * reachable or when MeshJS's answer disagrees with the indexer's — there is no
 * fallback number, by design.
 */
export async function connectToDevnet(): Promise<WalletRead> {
  const provider = new YaciProvider(INDEXER_URL, YACI_ADMIN_URL);
  const wallet = new MeshWallet({
    networkId: DEVNET_NETWORK_ID,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: DEVNET_MNEMONIC },
  });

  await wallet.init();
  const address = await wallet.getChangeAddress();

  // The indexer's own answer first: it is the only one of the two that fails
  // loudly, and it is what the MeshJS answer below is checked against.
  const indexerAmounts = await readIndexerAmounts(address);

  const [networkId, balance] = await Promise.all([
    wallet.getNetworkId(),
    wallet.getBalance(),
  ]);

  const meshAmounts = new Map(balance.map((a) => [a.unit, BigInt(a.quantity)]));
  if (!sameAmounts(indexerAmounts, meshAmounts)) {
    throw new Error(
      `the devnet indexer at ${INDEXER_URL} reports ${describeAmounts(indexerAmounts)} for ${address} while the MeshJS provider reports ${describeAmounts(meshAmounts)} — refusing to show either figure`,
    );
  }

  return {
    address,
    networkId,
    balance,
    keyHash: deserializeAddress(address).pubKeyHash,
    source: `derived from the devnet's standard throwaway mnemonic (devnet/.yaci-devnet.log, Default Addresses); read through a MeshJS YaciProvider against the local Yaci Store indexer at ${INDEXER_URL}, and checked against that indexer's own UTxO answer for the address (GET ${INDEXER_URL}addresses/${address}/utxos)`,
    endpoint: INDEXER_URL,
    via: "devnet-mnemonic",
  };
}

/**
 * The wallet declined: `enable()` was rejected because the user closed the
 * extension's popup, or the extension threw. This is a normal answer, not a
 * failure — the screen renders it as "not connected", never as an error.
 *
 * `name` is set explicitly so the context can recognise it across the dynamic
 * import (HMR can hand back a different module instance, so `instanceof` alone is
 * not enough).
 */
export class Cip30DeclinedError extends Error {
  constructor(
    readonly walletKey: string,
    readonly displayName: string,
    cause: unknown,
  ) {
    super(`the ${displayName} wallet declined the connection request — ${describeError(cause)}`);
    this.name = "Cip30DeclinedError";
  }
}

/**
 * The CIP-30 path: connect to the browser wallet itself and read everything from
 * it. `BrowserWallet.enable` calls `window.cardano[walletName].enable()`, which is
 * what opens the extension's popup; MeshJS then decodes the extension's CBOR
 * address and balance for us. The extension is the only source here — no indexer,
 * no provider, no second endpoint to cross-check against, and the screen says so.
 * A rejected `enable()` is the wallet declining (see `Cip30DeclinedError`).
 */
export async function connectWithCip30(
  walletName: string,
  displayName: string,
): Promise<WalletRead> {
  let wallet: BrowserWallet;
  try {
    wallet = await BrowserWallet.enable(walletName);
  } catch (err) {
    throw new Cip30DeclinedError(walletName, displayName, err);
  }
  try {
    const [address, networkId, balance] = await Promise.all([
      wallet.getChangeAddress(),
      wallet.getNetworkId(),
      wallet.getBalance(),
    ]);
    return {
      address,
      networkId,
      balance,
      keyHash: deserializeAddress(address).pubKeyHash,
      source: `read from the "${displayName}" CIP-30 extension installed in this browser (window.cardano.${walletName}), which itself decides which chain it is on; there is no second endpoint to check it against, so this figure is the extension's answer as given`,
      endpoint: `window.cardano.${walletName}`,
      via: "cip30",
      walletKey: walletName,
    };
  } catch (err) {
    throw new Error(
      `could not read a balance from the CIP-30 extension "${walletName}" — ${describeError(err)}`,
    );
  }
}
