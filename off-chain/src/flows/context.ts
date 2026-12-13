/**
 * The seam the flows meet their driver at.
 *
 * The flows under `src/flows/` are one implementation of every treasury
 * transaction, and they are driven two ways: the Node scripts hand them a
 * mnemonic-backed `MeshWallet` and a `YaciProvider`, and the browser hands them
 * the visitor's CIP-30 wallet and a `BlockfrostProvider`. Nothing here names
 * either driver — the context is the whole of what a flow may assume about the
 * chain it runs against, and it is the only place a chain connection enters the
 * flow code.
 *
 * Everything in this module is browser-safe: no `node:` import, no `fs`, no
 * `process.env`, no `import.meta`. The Node-only construction (dotenv, the
 * provider patch, the devnet faucet) lives in `scripts/lib/devnet.ts`.
 */

import type { ProposalTimingConfig } from "@contracts-library/meshjs";
import type {
  BlockInfo,
  IEvaluator,
  IFetcher,
  ISubmitter,
  UTxO,
} from "@meshsdk/core";

import type { Blueprint } from "../contract.js";

/**
 * The MeshJS provider surface the flows call.
 *
 * A `YaciProvider` (devnet or the Demeter Blockfrost port) and a
 * `BlockfrostProvider` both satisfy it. `fetchLatestBlock` is stated as required
 * because every flow needs a chain tip for its slot clock; MeshJS declares it
 * optional only for providers that do not have one.
 */
export interface ChainProvider extends IFetcher, ISubmitter, IEvaluator {
  fetchLatestBlock(): Promise<BlockInfo>;
  /**
   * The devnet's faucet. Present on a `YaciProvider`, absent on a public port,
   * and what the devnet-only helpers here key off.
   */
  addressTopup?(address: string, amount: string): Promise<void>;
  /**
   * How long a submitted transaction is given to become readable, in ms.
   *
   * A driver that knows the network sets it: a devnet produces a block about
   * every second, so 90 s is ample, while a public network's blocks are ~20 s
   * apart and its index caches `/txs/*` for up to 20 s more, so a transaction
   * already in a block can take minutes to appear. Left unset, a public-sized
   * budget is used.
   */
  txWaitMs?: number;
  /**
   * A local throwaway devnet: blocks about a second apart, a faucet, and one
   * registered pool (the block producer). A driver states it where the chain is
   * one; unset means a public network, where a pool is chosen from the list and
   * every transaction waits minutes to become readable.
   */
  devnet?: boolean;
  /**
   * The chain's Blockfrost-compatible base URL, with a trailing slash, for the
   * routes the MeshJS provider surface does not expose: a transaction's UTxOs, a
   * script's bytes by hash, an address's transactions and UTxOs, and the latest
   * epoch. A driver states it here the way it states `txWaitMs`, so no flow ever
   * reads a module-level endpoint.
   *
   * On a devnet it is the indexer (`http://localhost:8080/api/v1/`); on preprod
   * it is the Blockfrost port with its key as the first host label, so a bare
   * `fetch` reaches it.
   */
  storeUrl?: string;
  /**
   * The poll phase lengths a DAO launched against this chain defaults to.
   *
   * They are part of a deployment's *configuration* — `launchDao` writes them
   * into the settings instance's datum, and the proposal validator enforces them
   * — so the driver states them (a devnet's are seconds, a public network's
   * days) the way it states `txWaitMs`. Unset, the public-network phases are
   * used.
   */
  pollPhases?: ProposalTimingConfig;
}

/**
 * The wallet surface the flows use: a `MeshWallet` in Node, a CIP-30
 * `BrowserWallet` in the browser.
 *
 * `getChangeAddress`, `signTx` and `getUtxos` are the three every flow calls.
 * `submitTx` is optional: a `MeshWallet` submits through itself (and clears its
 * 10 s UTxO cache doing so), while a driver whose wallet only signs submits
 * through the provider instead. `getCollateral` and `getUsedAddresses` are
 * optional too, and only a script's own hand-built transaction asks for them.
 */
export interface ChainWallet {
  getChangeAddress(): Promise<string>;
  signTx(tx: string, partialSign?: boolean): Promise<string>;
  getUtxos(): Promise<UTxO[]>;
  submitTx?(tx: string): Promise<string>;
  getCollateral?(): Promise<UTxO[]>;
  getUsedAddresses?(): Promise<string[]>;
}

/**
 * The account that pays and signs a flow's transactions: a wallet plus the three
 * things the builders need to know about its address.
 */
export interface Account {
  wallet: ChainWallet;
  address: string;
  keyHash: string;
  enterpriseAddress: string;
}

/**
 * Everything a flow may assume about the chain it runs against.
 *
 * - `provider` reads, evaluates and submits, and carries the chain's connection
 *   details the MeshJS surface has no room for (`storeUrl`, `txWaitMs`).
 * - `wallet` signs; the payer is an `Account` built from it (see `accountOf`).
 * - `blueprint` is the compiled on-chain blueprint **as data**: the Node scripts
 *   read `blueprint/plutus.json`, the browser passes the bundle it carries. A
 *   build with none is reported when a flow needs a validator.
 */
export interface ChainContext {
  wallet: ChainWallet;
  provider: ChainProvider;
  /** 0 = testnet (a devnet and preprod are both 0). */
  networkId: number;
  blueprint: Blueprint | null;
  /**
   * The chain's Blockfrost-compatible base URL, with a trailing slash - the
   * routes the MeshJS provider surface does not expose (a transaction's UTxOs,
   * a script's bytes by hash, an address's transactions, the latest epoch).
   *
   * The entry points attach it to `provider` (see `chainFor`), because a flow
   * works from a provider and never from a context.
   */
  storeUrl: string;
  /** How long a submitted transaction is given to become readable, in ms. */
  txWaitMs?: number;
  /** The poll phase lengths a DAO launched here defaults to. */
  pollPhases?: ProposalTimingConfig;
  /** Where a flow's progress lines go. Silent by default. */
  log?: (line: string) => void;
}
