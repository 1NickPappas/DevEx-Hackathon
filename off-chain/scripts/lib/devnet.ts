/**
 * The Node driver: "a developer with a wallet and a provider" for a local Yaci
 * DevKit devnet or for preprod through Demeter.
 *
 * Everything here is the half that cannot run in a browser — the shared `.env`
 * is read with dotenv, the provider is patched for live cost models and 2xx
 * submits, and the funding wallet comes from `MNEMONIC`. The flow code itself
 * lives in `src/flows/` (browser-safe, one implementation for both drivers) and
 * takes the provider it is handed; this module is what builds that provider and
 * states its connection details.
 *
 * WHICH CHAIN is decided by INDEXER_URL (see ../.env.example):
 *   a URL    -> that local devnet. Yaci DevKit publishes it (devnet/Justfile).
 *   empty    -> Demeter, on preprod. Reads, the chain tip, the ledger's cost
 *               models and submission all go through the Blockfrost port; the
 *               scripts are evaluated offline, so no other API is needed.
 *   unset    -> the local default below, so a fresh checkout stays local.
 *
 * The Demeter port answers the same paths a devnet does (it is the API Yaci
 * Store imitates), so the provider itself is unchanged - only its base URL is,
 * and the key rides in that URL's first host label because MeshJS's providers
 * send no auth header. See docs/preprod.md.
 *
 * Other config, all from ../.env: YACI_ADMIN_URL (default
 * http://localhost:10000), MNEMONIC (the funding wallet; devnet/Justfile's
 * throwaway seed is the fallback), DEMETER_BLOCKFROST_KEY (or the
 * DEMETER_API_KEY the scaffold's contract names) and DEMETER_BLOCKFROST_URL.
 */

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  MeshWallet,
  resolveDataHash,
  type UTxO,
  YaciProvider,
} from "@meshsdk/core";
import { config as loadDotenv } from "dotenv";

import type { Account, ChainProvider } from "../../src/flows/context.js";
import { accountOf, describeError } from "../../src/flows/chain.js";
import { proposalTimings } from "../../src/flows/dao-round.js";
import { bundledBlueprint, type Blueprint } from "../../src/contract.js";

export type { YaciProvider };

// The shared ../.env is the connection seam, and this is where every off-chain
// entry point reads it: the scripts import this module, so none of them needs
// its own dotenv call (the tests load it separately to probe reachability
// first). First file wins, and the real environment still wins over all of it.
for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

export const NETWORK_ID = 0;
const DEVNET_STORE_URL = "http://localhost:8080/api/v1/";

/** How long a devnet transaction is given to become readable: a block a second. */
const DEVNET_TX_WAIT_MS = 90_000;
/** A public network's blocks are ~20 s apart and its index caches answers. */
const PUBLIC_TX_WAIT_MS = 600_000;

/**
 * The preprod base URL, with the port key as the first host label: `key` is
 * Demeter's per-port key, and MeshJS providers cannot set the `dmtr-api-key`
 * header, so the host carries it (Demeter documents this form for Mesh).
 */
function demeterStoreUrl(): string {
  const network = process.env.CARDANO_NETWORK ?? "preprod";
  const base = (
    process.env.DEMETER_BLOCKFROST_URL ??
    `https://cardano-${network}.blockfrost-m1.dmtr.host`
  )
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  const key = demeterKey();
  return key === "" ? `https://${base}/` : `https://${key}.${base}/`;
}

/** Demeter's key for the Blockfrost port: the explicit name, or the scaffold's. */
export function demeterKey(): string {
  return (
    process.env.DEMETER_BLOCKFROST_KEY?.trim() ??
    process.env.DEMETER_API_KEY?.trim() ??
    ""
  );
}

const configuredIndexer = process.env.YACI_STORE_URL ?? process.env.INDEXER_URL;

/**
 * True when a local devnet is configured: `INDEXER_URL` holds a URL. Blank is
 * the deliberate "no devnet" value the devnet lifecycle writes on `clean`, and
 * unset is a fresh checkout - both mean the local default, which for blank is
 * deliberately NOT what we want... so blank means Demeter, and unset means the
 * devnet default. That is the contract ../.env.example documents.
 */
export const ON_DEVNET: boolean =
  configuredIndexer === undefined || configuredIndexer.trim() !== "";

export const STORE_URL: string =
  configuredIndexer === undefined
    ? DEVNET_STORE_URL
    : configuredIndexer.trim() !== ""
      ? configuredIndexer.trim()
      : demeterStoreUrl();

/**
 * `STORE_URL` with the port key redacted: the key is part of the host, so
 * anything that prints the URL for a human (a banner, an error naming the
 * endpoint) must print this instead.
 */
export const STORE_URL_DISPLAY: string = STORE_URL.replace(
  /^https:\/\/[^.]+\.(?=.*dmtr\.host)/,
  "https://<key>.",
);

/** What this run talks to, for labels: the service reports it per deployment. */
export const NETWORK_NAME: string = ON_DEVNET
  ? "local-devnet"
  : (process.env.CARDANO_NETWORK ?? "preprod");

/**
 * What a funding wallet must hold on a public network before a deployment can
 * run, to warn *before* a run starts rather than partway through.
 *
 * The authoritative figure is computed at deploy time by `ensureLovelace`:
 * `(bounds + 1) x REF_SCRIPT_COIN + 200 ADA`, where `bounds` is `boundsFor`'s
 * four fixed bounds (recipient allow-list, ADA epoch cap, asset allow-list,
 * service-fee rate cap) plus one per configured asset. So a deployment with no
 * assets parks `5 x 50 = 250 ADA` and reserves 200 more: **450 ADA**. This
 * constant only has to be a floor that covers a run without assets; a run with
 * assets is checked exactly by `ensureLovelace` itself.
 */
export const PREPROD_MIN_LOVELACE = 450_000_000n;

export const ADMIN_URL =
  process.env.YACI_ADMIN_URL ?? "http://localhost:10000";

const sleep = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

let costModels: Promise<number[][]> | null = null;
function fetchCostModels(): Promise<number[][]> {
  costModels ??= (async () => {
    const res = await fetch(`${STORE_URL}epochs/latest/parameters`);
    if (!res.ok) throw new Error(`fetchCostModels: HTTP ${res.status}`);
    const data = (await res.json()) as {
      cost_models_raw?: {
        PlutusV1: number[];
        PlutusV2: number[];
        PlutusV3: number[];
      };
      cost_models?: Record<string, Record<string, number>>;
    };
    const raw = data.cost_models_raw;
    if (raw?.PlutusV1 && raw.PlutusV2 && raw.PlutusV3) {
      return [raw.PlutusV1, raw.PlutusV2, raw.PlutusV3];
    }
    const models = data.cost_models;
    if (!models?.PlutusV1 || !models.PlutusV2 || !models.PlutusV3) {
      throw new Error("fetchCostModels: devnet params carry no cost models");
    }
    const toList = (model: Record<string, number>) =>
      Object.entries(model)
        .sort(([a], [b]) => Number(a) - Number(b))
        .map(([, value]) => value);
    return [
      toList(models.PlutusV1),
      toList(models.PlutusV2),
      toList(models.PlutusV3),
    ];
  })();
  return costModels;
}


/**
 * The Node provider: a `YaciProvider` pointed at the configured chain, patched
 * for the things MeshJS leaves to the network.
 *
 * It also states the two connection details the flows read off a provider: the
 * chain's Blockfrost-compatible `storeUrl`, and how long a transaction is given
 * to become readable (`txWaitMs`) — a devnet's block lands in about a second,
 * while a public network's takes minutes to become readable.
 */
export function makeProvider(): YaciProvider {
  const provider = new YaciProvider(STORE_URL, ADMIN_URL);
  const patch = provider as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;

  (provider as ChainProvider).storeUrl = STORE_URL;
  (provider as ChainProvider).devnet = ON_DEVNET;
  (provider as ChainProvider).txWaitMs = ON_DEVNET
    ? DEVNET_TX_WAIT_MS
    : PUBLIC_TX_WAIT_MS;
  // The poll's phase lengths, with the documented `DEMO_PROPOSAL_PHASES_MS`
  // override applied: this is the only place that reads the environment, and a
  // deployment that names no phases gets these.
  (provider as ChainProvider).pollPhases = proposalTimings(process.env, ON_DEVNET);

  // YaciProvider does not implement cost models, and MeshJS's built-in defaults
  // are the previous protocol era's: pinning them makes the script-data hash
  // fail with ScriptIntegrityHashMismatch once the devnet runs a newer node.
  // Fetch the live devnet params instead.
  patch.fetchCostModels = fetchCostModels;

  // YaciProvider.submitTx only accepts HTTP 202; Yaci Store answers 200 with
  // the tx hash as the body, so submit directly and accept any 2xx.
  //
  // The content type differs by who answers: Yaci Store takes the hex as
  // `text/plain`, while Blockfrost's `/tx/submit` refuses that with HTTP 415
  // `Unsupported Media Type` and wants the CBOR itself as
  // `application/cbor`. Same route, two APIs - so pick by network.
  patch.submitTx = async (...args: unknown[]) => {
    const txHex = args[0] as string;
    try {
      const res = await fetch(`${STORE_URL}tx/submit`, {
        method: "POST",
        headers: ON_DEVNET
          ? { "Content-Type": "text/plain" }
          : { "Content-Type": "application/cbor" },
        body: ON_DEVNET ? txHex : Buffer.from(txHex, "hex"),
      });
      const body = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${body}`);
      try {
        return JSON.parse(body) as string;
      } catch {
        return body;
      }
    } catch (err) {
      throw new Error(`submitTx rejected: ${describeError(err)}`);
    }
  };

  // A deployment makes hundreds of reads across ~ten transactions, and the
  // managed preprod port sits behind an edge that intermittently answers with an
  // empty body (an empty `data` and Cloudflare headers - a transient upstream
  // hiccup, not a `429`: the port was answering 12/12 reads moments later).
  // Without a retry, whichever read hits that moment aborts the whole run, which
  // killed three real preprod deployments at three different steps. Retry the
  // reads every call site uses; a chain-level answer (`404` for a young tx) is
  // left to the caller's own polling, which knows what it is waiting for.
  for (const method of [
    "fetchAddressUTxOs",
    "fetchUTxOs",
    "fetchAccountInfo",
    "fetchLatestBlock",
  ] as const) {
    const original = patch[method]?.bind(provider);
    if (original === undefined) continue;
    patch[method] = async (...args: unknown[]) => {
      let lastError: unknown;
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        try {
          return await original(...args);
        } catch (err) {
          lastError = err;
          // Only the transport's own failures are worth retrying: a contract
          // refusal or a decode error would fail the same way five times.
          const message = describeError(err);
          if (!/timeout|ECONNRESET|ETIMEDOUT|socket hang up|"data":""/.test(message)) {
            throw err;
          }
          await sleep(1000 * attempt);
        }
      }
      throw lastError;
    };
  }

  // Yaci Store's own `data_hash` column is not always the hash of the
  // `inline_datum` it reports beside it: the wallet UTxO `deployTreasury` mints
  // is one where the two disagree (the store re-encodes some datums, the column
  // holds the ledger's). MeshJS's transaction serializer then refuses the UTxO
  // outright - "its dataHash, 64 hex digits, is not the hash of its
  // plutusData" - before anything is built. An inline datum never enters the
  // witness set, so for an **input** the hash column is not part of what is
  // submitted, and the datum that matters is the one the script reads; dropping
  // a column that disagrees with the datum beside it therefore repairs the
  // UTxO rather than hiding a problem.
  for (const method of ["fetchAddressUTxOs", "fetchUTxOs"] as const) {
    const original = patch[method]?.bind(provider);
    if (original === undefined) continue;
    patch[method] = async (...args: unknown[]) => {
      const utxos = (await original(...args)) as UTxO[];
      return utxos.map((utxo) => {
        const { dataHash, plutusData } = utxo.output;
        if (dataHash === undefined || plutusData === undefined) return utxo;
        if (resolveDataHash(plutusData) === dataHash.toLowerCase()) return utxo;
        return { ...utxo, output: { ...utxo.output, dataHash: undefined } };
      });
    };
  }

  return provider;
}

/**
 * The compiled on-chain blueprint as data, for a `ChainContext`.
 *
 * Read from `blueprint/plutus.json` when it is there — it is the artifact the
 * on-chain build writes, and reading it means a run uses what was just compiled
 * rather than whatever the library was last bundled with — and from the bundled
 * copy otherwise (a fresh checkout before `just build`, where the bundle is the
 * null placeholder too).
 */
export function blueprintFromFile(): Blueprint | null {
  const path = fileURLToPath(
    new URL("../../../blueprint/plutus.json", import.meta.url),
  );
  if (!existsSync(path)) return bundledBlueprint;
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as Blueprint;
  } catch (err) {
    throw new Error(`could not read ${path}: ${describeError(err)}`);
  }
}

/**
 * The devnet's standard throwaway mnemonic. Yaci DevKit derives its prefunded
 * `Default Addresses` from it and prints the phrase on startup; it is the same
 * public devnet seed the UI's `/wallet` page reads (`ui/src/lib/devnet.ts`).
 * Never a real one: it funds nothing outside this local chain.
 */
export const DEVNET_MNEMONIC: string =
  process.env.DEVNET_MNEMONIC ??
  "test test test test test test test test test test test test test test test test test test test test test test test sauce";

/**
 * The devnet's own funded account: a **stable** wallet derived from the
 * devnet's standard mnemonic, so repeated deployments pay from (and return
 * change to) one address rather than brewing a new key each time. Topped up
 * from the faucet when its balance is short of `minLovelace`; off a devnet
 * there is no faucet, and a balance below the threshold throws instead.
 *
 * `minLovelace` is the floor *this caller* needs, not a global one: it defaults
 * to the devnet's 5000 ADA top-up threshold on a devnet and to
 * `PREPROD_MIN_LOVELACE` off one, and a caller that knows its own requirement
 * passes it - the demo boot, whose preset decides how many reference scripts
 * (50 ADA each, parked) the run will publish.
 *
 * The flows' `fundedAccount` is the right shape for a throwaway test account;
 * this is the right shape for a long-running service.
 */
export async function devnetFunder(
  provider: YaciProvider,
  minLovelace?: bigint,
): Promise<Account> {
  // `minLovelace` is the devnet's faucet threshold, so off a devnet the default
  // has to be the preprod floor instead: 5000 ADA there would let a wallet with
  // 1 ADA pass this check and then fail mid-deployment, which is the confusing
  // failure this guard exists to prevent.
  const min = minLovelace ?? (ON_DEVNET ? 5_000_000_000n : PREPROD_MIN_LOVELACE);
  // On a public network the devnet's seed is not a fallback: `DEVNET_MNEMONIC`
  // is committed to this repository and printed by the devnet it funds, so a
  // wallet derived from it would be spendable by anyone who has read the repo.
  // Sending testnet ADA to it would be funding a stranger's key.
  const mnemonic = process.env.MNEMONIC?.trim();
  if (mnemonic === undefined || mnemonic === "") {
    throw new Error(
      ON_DEVNET
        ? "no MNEMONIC and no DEVNET_MNEMONIC: nothing to fund from"
        : `no MNEMONIC is set, and the devnet's seed is not a fallback off a devnet: ` +
            `it is committed to this repository, so an address derived from it is ` +
            `one anyone who has read the repo can spend. Set MNEMONIC in ../.env ` +
            `to a wallet you control, funded with at least ${PREPROD_MIN_LOVELACE} lovelace.`,
    );
  }
  const wallet = new MeshWallet({
    networkId: NETWORK_ID,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: mnemonic.split(/\s+/) },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();

  const balance = async (): Promise<bigint> => {
    const utxos = await provider.fetchAddressUTxOs(address);
    return utxos.reduce(
      (sum, utxo) =>
        sum +
        BigInt(
          utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
        ),
      0n,
    );
  };

  const available = await balance();
  if (available < min) {
    if (!ON_DEVNET) {
      throw new Error(
        `the MNEMONIC in ../.env derives ${address} on ${NETWORK_NAME}, and it holds ` +
          `${available} lovelace. This run needs at least ${min} lovelace before it ` +
          `starts (50 ADA per published reference script, plus a reserve and the ` +
          `transactions that follow), and there is no faucet out here to top it up. ` +
          `Send at least ${min} lovelace to the wallet that mnemonic describes (this ` +
          `address) and retry.`,
      );
    }
    await provider.addressTopup(address, "10000");
    await waitForUtxoCount(provider, address, 1);
  }

  return await accountOf(wallet, NETWORK_ID);
}

/** Poll the address route until it lists `atLeast` UTxOs for `address`. */
async function waitForUtxoCount(
  provider: YaciProvider,
  address: string,
  atLeast: number,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const utxos = await provider.fetchAddressUTxOs(address);
    if (utxos.length >= atLeast) return;
    await sleep(1000);
  }
  throw new Error(`address ${address} never reached ${atLeast} UTxOs`);
}

/**
 * Sign with the account's own wallet and submit through it.
 *
 * Node-only by design: a `MeshWallet` both signs and submits (and its
 * `submitTx` clears the wallet's ten-second UTxO cache, which is what keeps a
 * transaction built right after another one from spending the same input
 * twice). In the browser the visitor's extension is asked only to sign, and the
 * flows submit through the provider instead (`signAndSubmit` in
 * `src/flows/chain.ts`).
 */
export async function signAndSubmit(
  account: Account,
  tx: string,
): Promise<string> {
  return account.wallet.submitTx!(await account.wallet.signTx(tx, true));
}


