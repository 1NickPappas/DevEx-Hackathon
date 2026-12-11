/**
 * Minimal Yaci DevKit harness for the DAO play script.
 *
 * Adapted (trimmed) from contracts-library/offchain/meshjs/e2e/src/devnet.ts
 * (Apache-2.0). It stands in for "a developer with a wallet and a provider":
 * a YaciProvider patched for the devnet's live cost models and 2xx submits, a
 * local (Scalus) evaluator on the devnet's slot clock, a funded wallet, and
 * sign/submit/wait helpers.
 *
 * Config from env (the shared devnet lifecycle publishes these to ../.env):
 *   INDEXER_URL / YACI_STORE_URL  (default http://localhost:8080/api/v1/)
 *   YACI_ADMIN_URL                (default http://localhost:10000)
 */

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

export type { YaciProvider };

export const NETWORK_ID = 0;
export const STORE_URL =
  process.env.YACI_STORE_URL ??
  process.env.INDEXER_URL ??
  "http://localhost:8080/api/v1/";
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
  patch.submitTx = async (...args: unknown[]) => {
    const txHex = args[0] as string;
    try {
      const res = await fetch(`${STORE_URL}tx/submit`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: txHex,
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

export async function waitForTx(
  provider: YaciProvider,
  txHash: string,
  timeoutMs = 90_000,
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
 * from the faucet when its balance is short of `minLovelace`.
 *
 * The flows' `fundedAccount` is the right shape for a throwaway test account;
 * this is the right shape for a long-running service.
 */
export async function devnetFunder(
  provider: YaciProvider,
  minLovelace = 5_000_000_000n,
): Promise<Account> {
  const wallet = new MeshWallet({
    networkId: NETWORK_ID,
    fetcher: provider,
    submitter: provider,
    key: {
      type: "mnemonic",
      words: (process.env.MNEMONIC ?? DEVNET_MNEMONIC).trim().split(/\s+/),
    },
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

  if ((await balance()) < minLovelace) {
    await provider.addressTopup(address, "10000");
    await waitForUtxoCount(provider, address, 1);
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
