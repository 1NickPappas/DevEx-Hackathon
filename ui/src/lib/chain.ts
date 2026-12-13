/**
 * The one chain read: a cached Blockfrost GET, and nothing else.
 *
 * Every page that shows a real number goes through here. There is no backend:
 * the browser talks to Demeter's Blockfrost port directly (see DEMO_PREPROD.md),
 * or to the local devnet's Blockfrost-compatible Yaci Store when
 * `VITE_BLOCKFROST_URL` is unset. The deployed key is public by construction —
 * a static site cannot hide one — so it is treated as rotatable, not secret.
 *
 * Two rules keep the port's request budget intact (20 req/s, and a cold DAO
 * page is ~8 reads):
 *
 *   1. every response is cached for the session, keyed by URL, so a reload of a
 *      page costs nothing; concurrent readers of the same URL share one request;
 *   2. a failed read is NOT cached, so the pages fall back to the labelled mock
 *      and a later refresh can try again. Nothing here polls.
 *
 * No MeshJS import: the mock pages must not pay for it, and neither should a
 * fetch.
 */

/**
 * Where reads go. A configured Blockfrost port wins; otherwise the local
 * devnet's indexer, the same default as `devnet.ts`. An empty variable counts as
 * unset — a blank line in `.env` is not a URL.
 */
const CONFIGURED_URL = [import.meta.env.VITE_BLOCKFROST_URL, import.meta.env.VITE_INDEXER_URL].find(
  (value): value is string => typeof value === "string" && value.length > 0,
);
export const CHAIN_URL: string = (CONFIGURED_URL ?? "http://localhost:8080/api/v1/").replace(
  /\/+$/,
  "",
);

/**
 * The Blockfrost `project_id`, when reads go to a keyed port (preprod). Exported
 * because the write path (`chain-context.ts`) has to hand the same key to a
 * MeshJS provider, and the two must never drift.
 */
const RAW_KEY: unknown = import.meta.env.VITE_BLOCKFROST_KEY;
export const CHAIN_KEY: string = typeof RAW_KEY === "string" ? RAW_KEY : "";

/**
 * Whether the write path's chain is a local throwaway devnet: no Blockfrost port
 * is configured, so `CHAIN_URL` is the devnet's own indexer. The flows pick a
 * different default stake pool and a shorter confirmation budget there, so
 * `chain-context.ts` states this on the provider rather than letting it assume a
 * public network.
 */
export const CHAIN_IS_DEVNET: boolean =
  typeof import.meta.env.VITE_BLOCKFROST_URL !== "string" ||
  import.meta.env.VITE_BLOCKFROST_URL.length === 0;

/**
 * The explorer every link on this site points at. One origin, so a transaction
 * link and an address link can never end up on different hosts.
 */
const EXPLORER = "https://preprod.cardanoscan.io";

/** A transaction's page there. */
export const PREPROD_EXPLORER = `${EXPLORER}/transaction/`;

/** The same explorer's page for an address - the treasury a card shows. */
export const PREPROD_EXPLORER_ADDRESS = `${EXPLORER}/address/`;

/** One Blockfrost UTxO, as `/addresses/{address}/utxos` returns it. */
export type ChainUtxo = {
  tx_hash: string;
  output_index: number;
  /** The address the output sits at. Absent from some ports' reference-input lists. */
  address?: string;
  amount: { unit: string; quantity: string }[];
  /** The CBOR of the inline datum, when the output carries one. */
  inline_datum?: string | null;
  /** The CBOR of the reference script published with the output, when there is one. */
  script_ref?: string | null;
  /** That script's hash — what names a reference-script UTxO without reading its bytes. */
  reference_script_hash?: string | null;
};

/** One `{address, quantity}` entry, as `/assets/{unit}/addresses` returns it. */
export type ChainAssetAddress = { address: string; quantity: number };

/**
 * The fields of `/accounts/{stake_address}` the pages read. Every field is
 * optional: the local devnet's answer is a subset of Blockfrost's.
 */
export type ChainAccount = {
  active?: boolean;
  /** Rewards already withdrawn. */
  rewards_sum?: string;
  /** The pool the credential is delegated to, or absent when it is not. */
  pool_id?: string | null;
};

const cache = new Map<string, Promise<unknown>>();

/**
 * The headers every request to the port carries: `project_id` only where the
 * port is keyed (preprod's Demeter endpoint), never on a local devnet.
 */
export function chainHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return CHAIN_KEY.length > 0 ? { ...extra, project_id: CHAIN_KEY } : extra;
}

/**
 * One GET, cached per URL for the session unless `fresh` is set. A non-2xx
 * answer throws, with the URL in the message, and is evicted from the cache so a
 * retry is possible.
 */
function getJson<T>(path: string, fresh = false): Promise<T> {
  const cached = fresh ? undefined : cache.get(path);
  if (cached !== undefined) return cached as Promise<T>;

  const promise = (async (): Promise<T> => {
    const headers = chainHeaders({ accept: "application/json" });
    let res: Response;
    try {
      res = await fetch(`${CHAIN_URL}${path}`, { headers });
    } catch (err) {
      // A dead port is the common case on a machine without a devnet, and the
      // pages show this message — so it names the URL and the reason.
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`${CHAIN_URL}${path} could not be reached — ${reason}`);
    }
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} — ${CHAIN_URL}${path}`);
    return (await res.json()) as T;
  })();

  if (!fresh) {
    cache.set(path, promise);
    promise.catch(() => cache.delete(path));
  }
  return promise;
}

/**
 * Every UTxO sitting at `address` (one page; the ports default to a short one).
 * `fresh` skips the session's cache, for a read that has to be current.
 */
export function addressUtxos(address: string, page = 1, fresh = false): Promise<ChainUtxo[]> {
  return getJson<ChainUtxo[]>(`/addresses/${address}/utxos?count=100&page=${page}`, fresh);
}

/**
 * Every UTxO at an address, following pages until one comes back short. The
 * payer address accumulates a 50 ADA reference-script UTxO per deployment, so a
 * single page is not enough to find them all on a devnet that has been deployed
 * to repeatedly.
 */
export async function allAddressUtxos(
  address: string,
  maxPages = 5,
  fresh = false,
): Promise<ChainUtxo[]> {
  const all: ChainUtxo[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const batch = await addressUtxos(address, page, fresh);
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

/**
 * One transaction. A devnet's port answers with full UTxOs under `inputs`,
 * `outputs` and `reference_inputs`; preprod's answers with counts instead, which
 * is why every field is read through `utxoList`.
 */
export type ChainTx = {
  hash: string;
  inputs?: ChainUtxo[] | number;
  outputs?: ChainUtxo[] | number;
  reference_inputs?: ChainUtxo[] | number;
};

/** The UTxO list a transaction field carries, or none when the port sent a count. */
export function utxoList(field: ChainUtxo[] | number | undefined): ChainUtxo[] {
  return Array.isArray(field) ? field : [];
}

/** One transaction, as `/txs/{hash}` returns it. */
export function txDetail(txHash: string): Promise<ChainTx> {
  return getJson<ChainTx>(`/txs/${txHash}`);
}

/** One transaction's inputs and outputs, as `/txs/{hash}/utxos` returns them. */
export function txUtxos(txHash: string): Promise<{ inputs: ChainUtxo[]; outputs: ChainUtxo[] }> {
  return getJson<{ inputs: ChainUtxo[]; outputs: ChainUtxo[] }>(`/txs/${txHash}/utxos`);
}

/**
 * The chain tip. Its slot and time anchor the slot clock a transaction's
 * validity window is converted with, and both testnets run 1 s slots.
 */
export type ChainTip = { time: number; height: number; slot: number };

/** The freshest block. */
export function chainTip(): Promise<ChainTip> {
  return getJson<ChainTip>("/blocks/latest");
}

/**
 * A script's own bytes, by hash. A UTxO states a reference script by its hash
 * alone, and a builder needs the code itself to witness a script by reference —
 * the hash is what the ledger checks, so the caller verifies this against it.
 */
export async function scriptCbor(hash: string): Promise<string> {
  const answer = await getJson<{ cbor?: unknown }>(`/scripts/${hash}/cbor`);
  if (typeof answer.cbor !== "string" || answer.cbor.length === 0) {
    throw new Error(`the port holds no script for ${hash}`);
  }
  return answer.cbor;
}

/** Every address holding the asset `unit` (policy id + name, hex). */
export function assetAddresses(unit: string): Promise<ChainAssetAddress[]> {
  return getJson<ChainAssetAddress[]>(`/assets/${unit}/addresses`);
}

/** The reward account behind a stake address. */
export function accountInfo(stakeAddress: string): Promise<ChainAccount> {
  return getJson<ChainAccount>(`/accounts/${stakeAddress}`);
}
