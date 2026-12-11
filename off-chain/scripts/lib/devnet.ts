/**
 * The off-chain chain seam: "a developer with a wallet and a provider", for a
 * local Yaci DevKit devnet or for preprod through Demeter.
 *
 * Adapted (trimmed) from contracts-library/offchain/meshjs/e2e/src/devnet.ts
 * (Apache-2.0): a YaciProvider patched for live cost models and 2xx submits, a
 * local (Scalus) evaluator on the chain's slot clock, a funded wallet, and
 * sign/submit/wait helpers.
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

import { existsSync } from "node:fs";

import {
  type Action,
  customNetwork,
  deserializeAddress,
  type IEvaluator,
  type IFetcher,
  MeshTxBuilder,
  MeshWallet,
  type PartsInput,
  pubKeyAddress,
  type SlotConfig,
  serializeAddressObj,
  TxBuilder,
  type UTxO,
  YaciProvider,
} from "@meshsdk/core";
import { OfflineEvaluatorScalus } from "@meshsdk/core-cst";
import { config as loadDotenv } from "dotenv";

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

/** Pull the most informative message out of an error (axios bodies, etc.). */
export function describeError(err: unknown): string {
  const e = err as
    | { response?: { data?: unknown }; message?: unknown }
    | string;
  if (typeof e === "string") return e;
  if (e?.response?.data !== undefined) {
    const data = e.response.data;
    return typeof data === "string" ? data : JSON.stringify(data);
  }
  if (e?.message !== undefined) return String(e.message);
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

export function makeProvider(): YaciProvider {
  const provider = new YaciProvider(STORE_URL, ADMIN_URL);
  const patch = provider as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;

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

  return provider;
}

let costModels: Promise<[number[], number[], number[]]> | null = null;
function fetchCostModels(): Promise<[number[], number[], number[]]> {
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

class DevnetEvaluator implements IEvaluator {
  readonly acceptsKnownUtxos = true;
  private inner?: Promise<OfflineEvaluatorScalus>;

  constructor(private readonly fetcher: IFetcher) {}

  evaluateTx(
    tx: string,
    additionalUtxos?: UTxO[],
    additionalTxs?: string[],
  ): Promise<Omit<Action, "data">[]> {
    this.inner ??= (async () => {
      const { zeroTime, zeroSlot, slotLength } = await devnetSlotConfig();
      return new OfflineEvaluatorScalus(
        this.fetcher,
        "testnet",
        { zeroTime, zeroSlot, slotLength },
        await fetchCostModels(),
      );
    })();
    return this.inner.then((e) =>
      e.evaluateTx(tx, additionalUtxos, additionalTxs),
    );
  }
}

/** A low-level builder that evaluates every script locally against the devnet. */
export function newTxBuilder(provider: YaciProvider): MeshTxBuilder {
  return new MeshTxBuilder({
    fetcher: provider,
    submitter: provider,
    evaluator: new DevnetEvaluator(provider),
  });
}

const sleep = (ms: number) => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

interface Tip {
  slot: number;
  time: number;
}

async function chainTip(): Promise<Tip> {
  const res = await fetch(`${STORE_URL}blocks/latest`);
  if (!res.ok) throw new Error(`blocks/latest failed: ${res.status}`);
  const b = (await res.json()) as Tip;
  return { slot: b.slot, time: b.time };
}

export async function chainNowMs(): Promise<number> {
  return (await chainTip()).time * 1000;
}

export async function devnetSlotConfig(): Promise<SlotConfig> {
  const tip = await chainTip();
  const slotLength = 1000;
  return {
    zeroTime: tip.time * 1000 - tip.slot * slotLength,
    zeroSlot: 0,
    slotLength,
    startEpoch: 0,
    epochLength: 432000,
  };
}

/**
 * Wait for a submitted transaction to be readable back off the chain.
 *
 * The budget is network-dependent, and that is not a nicety: on a devnet a
 * block lands in about a second and the indexer answers immediately, so 90 s is
 * ample. On preprod blocks are ~20 s apart and Blockfrost caches `/txs/*`
 * responses for up to 20 s, so a transaction that is *already in a block* can
 * still take minutes to appear - a 90 s budget abandons a deployment that
 * actually succeeded. (Seen for real: tx `d98cba27…` was in block 5517296 while
 * the 90 s wait gave up on it.)
 */
export async function waitForTx(
  provider: YaciProvider,
  txHash: string,
  timeoutMs = ON_DEVNET ? 90_000 : 600_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await provider.fetchUTxOs(txHash)).length > 0) return;
    } catch {
      // not indexed yet
    }
    await sleep(2000);
  }
  throw new Error(`tx ${txHash} not on-chain within ${timeoutMs}ms`);
}

export interface Account {
  wallet: MeshWallet;
  address: string;
  keyHash: string;
  enterpriseAddress: string;
}

export async function fundedAccount(
  provider: YaciProvider,
  adaTopups: number[] = [10_000, 10_000],
): Promise<Account> {
  if (!ON_DEVNET) {
    throw new Error(
      `fundedAccount() brews a throwaway wallet and tops it up from the local ` +
        `devnet's faucet, so it is devnet-only. On ${NETWORK_NAME} the funding ` +
        `wallet is the MNEMONIC in ../.env — use devnetFunder().`,
    );
  }
  const wallet = new MeshWallet({
    networkId: NETWORK_ID,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: MeshWallet.brew() as string[] },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  for (const amount of adaTopups) {
    for (let attempt = 1; ; attempt++) {
      try {
        await provider.addressTopup(address, String(amount));
        break;
      } catch (err) {
        if (attempt >= 5) throw err;
        console.warn(
          `[devnet] topup failed (attempt ${attempt}), retrying:`,
          describeError(err).slice(0, 120),
        );
        await sleep(1_500 * attempt);
      }
    }
  }
  await waitForUtxoCount(provider, address, adaTopups.length);
  const { pubKeyHash } = deserializeAddress(address);
  const enterpriseAddress = serializeAddressObj(
    pubKeyAddress(pubKeyHash),
    NETWORK_ID,
  );
  return { wallet, address, keyHash: pubKeyHash, enterpriseAddress };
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
 * from the faucet when its balance is short of `minLovelace`; off a devnet the
 * threshold defaults to `PREPROD_MIN_LOVELACE` and no faucet is called.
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
  if (ON_DEVNET) {
    if (available < min) {
      await provider.addressTopup(address, "10000");
      await waitForUtxoCount(provider, address, 1);
    }
  } else if (available < PREPROD_MIN_LOVELACE) {
    // There is no faucet to call out here, and no address of ours to fund: the
    // wallet has to be the user's own. The figure below is the floor for a
    // deployment with no assets; `ensureLovelace` checks it exactly at deploy
    // time (`(bounds + 1) x 50 ADA + 200 ADA`).
    throw new Error(
      `the MNEMONIC in ../.env derives ${address} on ${NETWORK_NAME}, and it holds ` +
        `${available} lovelace. A deployment parks 50 ADA per published reference ` +
        `script (four bounds with no assets) plus a 200 ADA reserve, so send at ` +
        `least ${PREPROD_MIN_LOVELACE} lovelace to the wallet that mnemonic ` +
        `describes (this address) and retry.`,
    );
  }

  const { pubKeyHash } = deserializeAddress(address);
  return {
    wallet,
    address,
    keyHash: pubKeyHash,
    enterpriseAddress: serializeAddressObj(pubKeyAddress(pubKeyHash), NETWORK_ID),
  };
}

/**
 * The devnet's own epoch length, in milliseconds, read off the chain (Yaci
 * reports each epoch's `start_time`/`end_time`). This is the period a
 * deployment's per-epoch caps charge to, so "per epoch" is the chain's epoch
 * and not a constant of ours. Falls back to 600_000 ms (the devnet's default
 * epoch) when the indexer does not answer.
 */
export async function devnetEpochMs(fallbackMs = 600_000): Promise<number> {
  try {
    const res = await fetch(`${STORE_URL}epochs/latest`);
    if (!res.ok) return fallbackMs;
    const epoch = (await res.json()) as {
      start_time?: number;
      end_time?: number;
    };
    const { start_time, end_time } = epoch;
    if (typeof start_time !== "number" || typeof end_time !== "number") {
      return fallbackMs;
    }
    const ms = (end_time - start_time) * 1000;
    return ms > 0 ? ms : fallbackMs;
  } catch {
    return fallbackMs;
  }
}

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

export async function scriptOutputOf(
  provider: YaciProvider,
  txHash: string,
  scriptAddress: string,
): Promise<UTxO> {
  const outs = await provider.fetchUTxOs(txHash);
  const found = outs.find((u) => u.output.address === scriptAddress);
  if (!found)
    throw new Error(`no script output at ${scriptAddress} in ${txHash}`);
  return found;
}

export async function signAndSubmit(
  account: Account,
  tx: string,
): Promise<string> {
  return account.wallet.submitTx(await account.wallet.signTx(tx, true));
}

async function devnetTxBuilder(provider: YaciProvider): Promise<TxBuilder> {
  const slots = await devnetSlotConfig();
  return new TxBuilder({
    network: customNetwork({
      networkId: NETWORK_ID,
      systemStart: slots.zeroTime,
      slotLengthMs: slots.slotLength,
      epochLength: slots.epochLength,
    }),
    provider,
  });
}

/** Build `parts` on the devnet with `payer` paying and taking the change. */
export async function buildWith(
  provider: YaciProvider,
  payer: Account,
  parts: PartsInput,
  utxos?: UTxO[],
): Promise<string> {
  const builder = await devnetTxBuilder(provider);
  const { tx } = await builder.build(parts, {
    payer: {
      changeAddress: payer.address,
      utxos: utxos ?? (await payer.wallet.getUtxos()),
    },
  });
  return tx;
}
