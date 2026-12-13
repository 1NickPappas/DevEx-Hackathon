/**
 * The chain plumbing every flow runs on: a provider-agnostic builder, a chain
 * clock, a bounded transaction reader, a payer's spendable UTxOs, and the
 * build/sign/submit/wait loop.
 *
 * Moved here from `scripts/lib/devnet.ts` (which keeps the Node-only half:
 * dotenv, the provider patch, the devnet faucet). Everything in this module
 * takes the provider (or the whole `ChainContext`) as an argument — nothing
 * reads a module-level endpoint, an environment variable or the filesystem — so
 * the same code drives a Yaci DevKit devnet, the Demeter Blockfrost port and a
 * browser's `BlockfrostProvider`.
 *
 * Two rules the flows depend on:
 *
 *  - **A UTxO about to become an input is read through the transaction route**
 *    (`utxoOf`), never the address route: Yaci reports a `dataHash` for an
 *    inline-datum output that is not the hash of the datum it reports beside it,
 *    and MeshJS refuses such a UTxO outright.
 *  - **The transaction route is bounded** (`txOutputs`): MeshJS's provider
 *    retries a `/txs/{hash}/utxos` that 404s without bound, so an unbounded read
 *    of a hash the chain has never had hangs its caller for as long as the
 *    process lives.
 */

import {
  type Action,
  customNetwork,
  deserializeAddress,
  type IEvaluator,
  MeshTxBuilder,
  MeshWallet,
  type PartsInput,
  pubKeyAddress,
  resolveTxHash,
  type SlotConfig,
  serializeAddressObj,
  TxBuilder,
  type TxInput,
  type UTxO,
} from "@meshsdk/core";
import { OfflineEvaluatorScalus } from "@meshsdk/core-cst";

import type {
  Account,
  ChainContext,
  ChainProvider,
  ChainWallet,
} from "./context.js";

export type { Account, ChainContext, ChainProvider, ChainWallet } from "./context.js";

/**
 * The network id every chain in this project runs on: 0, the testnet id a Yaci
 * devnet and preprod share.
 */
export const NETWORK_ID = 0;

/**
 * The parts a flow asks for, or a way to derive them from the clock of the
 * attempt that is building them.
 *
 * The function form exists for the rebuild: `landTx` retries a transaction
 * around an input set the chain has moved on, and a public network spends
 * minutes between attempts - so a validity window captured before the call can
 * have passed by the time a retry submits it. Parts that pin a window to a
 * chain event (a proposal's `start_time` is the create's own upper bound) must
 * be passed as they are: their rebuild is refused rather than shifted.
 */
export type PartsFor = (nowMs: number) => PartsInput | Promise<PartsInput>;
export type PartsOrNow = PartsInput | PartsFor;

/** Resolve `PartsOrNow` for one attempt. */
export async function partsAt(
  parts: PartsOrNow,
  nowMs: number,
): Promise<PartsInput> {
  return typeof parts === "function" ? await parts(nowMs) : parts;
}

/**
 * The `accepted` callback the flows take: build from `payer`, sign with it,
 * submit, and wait for the chain to show it.
 */
export type Accepted = (
  label: string,
  payer: Account,
  parts: PartsOrNow,
) => Promise<string>;

/**
 * The `accepted` callback a driver hands the flows.
 *
 * A `PartsFor` argument is re-derived on every attempt, which is what keeps a
 * rebuilt transaction's validity window fresh (see `PartsFor`).
 */
export function accepting(p: {
  provider: ChainProvider;
  log?: (message: string) => void;
  /** The UTxOs to pay from, re-read on every attempt (defaults to the wallet's own). */
  utxos?: (payer: Account) => Promise<UTxO[]>;
  /** Called with every hash that lands, in order. */
  onTx?: (hash: string) => void;
}): Accepted {
  return async (label, payer, parts) => {
    const hash = await landTx(
      p.provider,
      label,
      async (nowMs) =>
        buildWith(
          p.provider,
          payer,
          await partsAt(parts, nowMs),
          p.utxos === undefined ? undefined : await p.utxos(payer),
          nowMs,
        ),
      [payer],
      p.log,
    );
    p.onTx?.(hash);
    return hash;
  };
}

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

const sleep = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

/** `promise`, or a rejection after `ms`. */
async function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  const late = Promise.withResolvers<T>();
  const timer = setTimeout(() => late.reject(new Error(`no answer within ${ms} ms`)), ms);
  try {
    return await Promise.race([promise, late.promise]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- the clock

interface Tip {
  slot: number;
  time: number;
}

/**
 * The chain's latest block, through the provider.
 *
 * `fetchLatestBlock` is what both a Yaci devnet and a Blockfrost port answer, and
 * the Node driver's provider patch wraps it in a retry (the managed preprod port
 * intermittently answers with an empty body).
 */
async function chainTip(provider: ChainProvider): Promise<Tip> {
  const block = await provider.fetchLatestBlock();
  return { slot: Number(block.slot), time: block.time };
}

/** The chain's own time, in POSIX ms. */
export async function chainNowMs(provider: ChainProvider): Promise<number> {
  return (await chainTip(provider)).time * 1000;
}

/** The slot clock a transaction's validity window is converted with. */
export async function devnetSlotConfig(
  provider: ChainProvider,
): Promise<SlotConfig> {
  const tip = await chainTip(provider);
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
 * The chain's Blockfrost-compatible base URL, with a trailing slash.
 *
 * The flows read routes MeshJS's provider surface has no method for (a
 * transaction's UTxOs, a script's bytes, an address's transactions, the latest
 * epoch), and the base URL is the driver's to state on its provider.
 */
export function storeUrlOf(provider: ChainProvider): string {
  const url = provider.storeUrl?.trim();
  if (url === undefined || url === "") {
    throw new Error(
      "this provider does not name the chain's Blockfrost-compatible base URL " +
        "(provider.storeUrl), which the flows need for the routes MeshJS does " +
        "not expose",
    );
  }
  return url.endsWith("/") ? url : `${url}/`;
}

/**
 * The chain's epoch length in milliseconds, read off its indexer (Yaci and
 * Blockfrost both report each epoch's `start_time`/`end_time`; the provider
 * surface exposes neither). This is the period a deployment's per-epoch caps
 * charge to, so "per epoch" is the chain's epoch and not a constant of ours.
 * Falls back to 600_000 ms (the devnet's default epoch) when the indexer does
 * not answer.
 */
export async function devnetEpochMs(
  provider: ChainProvider,
  fallbackMs = 600_000,
): Promise<number> {
  try {
    const res = await fetch(`${storeUrlOf(provider)}epochs/latest`);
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

// ------------------------------------------------------------- the evaluator

/** A low-level builder that evaluates every script locally against the chain. */
export function newTxBuilder(provider: ChainProvider): MeshTxBuilder {
  return new MeshTxBuilder({
    fetcher: provider,
    submitter: provider,
    evaluator: new LocalEvaluator(provider),
  });
}

/**
 * The chain's cost models, memoised per provider.
 *
 * MeshJS's built-in defaults are the previous protocol era's, and pinning them
 * makes the script-data hash fail with `ScriptIntegrityHashMismatch` once the
 * chain runs a newer node — so the live ones are read through the provider. On a
 * devnet that is the Node driver's patch (YaciProvider has no cost models of its
 * own); on a Blockfrost port it is the provider's own implementation.
 */
const costModels = new WeakMap<ChainProvider, Promise<number[][]>>();
function fetchCostModels(provider: ChainProvider): Promise<number[][]> {
  let models = costModels.get(provider);
  if (models === undefined) {
    models = provider.fetchCostModels();
    costModels.set(provider, models);
  }
  return models;
}

/** MeshJS's local (Scalus) evaluator, anchored on the chain's own slot clock. */
class LocalEvaluator implements IEvaluator {
  readonly acceptsKnownUtxos = true;
  private inner?: Promise<OfflineEvaluatorScalus>;

  constructor(private readonly provider: ChainProvider) {}

  evaluateTx(
    tx: string,
    additionalUtxos?: UTxO[],
    additionalTxs?: string[],
  ): Promise<Omit<Action, "data">[]> {
    this.inner ??= (async () => {
      const { zeroTime, zeroSlot, slotLength } = await devnetSlotConfig(this.provider);
      return new OfflineEvaluatorScalus(
        this.provider,
        "testnet",
        { zeroTime, zeroSlot, slotLength },
        await fetchCostModels(this.provider),
      );
    })();
    return this.inner.then((e) =>
      e.evaluateTx(tx, additionalUtxos, additionalTxs),
    );
  }
}

// ------------------------------------------------------------------ waiting

/** A public network's blocks are ~20 s apart and its index caches answers. */
const PUBLIC_TX_WAIT_MS = 600_000;

/** How long `waitForTx` gives a submitted transaction to become readable. */
function txWaitMs(provider: ChainProvider, override?: number): number {
  return override ?? provider.txWaitMs ?? PUBLIC_TX_WAIT_MS;
}

/**
 * Wait for a submitted transaction to be readable back off the chain.
 *
 * The budget is network-dependent and that is not a nicety: a 90 s budget
 * abandons a preprod deployment that actually succeeded (seen for real: a
 * transaction was in block 5517296 while the 90 s wait gave up on it). A driver
 * states the budget on its provider (`ChainProvider.txWaitMs`); unset, the
 * public-network one is used.
 */
export async function waitForTx(
  provider: ChainProvider,
  txHash: string,
  timeoutMs?: number,
): Promise<void> {
  const budget = txWaitMs(provider, timeoutMs);
  const deadline = Date.now() + budget;
  while (Date.now() < deadline) {
    try {
      if ((await provider.fetchUTxOs(txHash)).length > 0) return;
    } catch {
      // not indexed yet
    }
    await sleep(2000);
  }
  throw new Error(`tx ${txHash} not on-chain within ${budget}ms`);
}

async function waitForUtxoCount(
  provider: ChainProvider,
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
 * Brew a throwaway wallet and top it up from the local devnet's faucet.
 *
 * Devnet-only by construction: a public port has no faucet to top up from, so
 * the account it would return could never pay for anything. Off a devnet the
 * funding wallet is the driver's own (`devnetFunder` in Node, the visitor's
 * wallet in the browser).
 */
export async function fundedAccount(
  provider: ChainProvider,
  adaTopups: number[] = [10_000, 10_000],
): Promise<Account> {
  if (typeof provider.addressTopup !== "function") {
    throw new Error(
      `fundedAccount() brews a throwaway wallet and tops it up from the local ` +
        `devnet's faucet, so it is devnet-only - and this provider has no faucet ` +
        `(no addressTopup). Fund an account from the driver's own wallet instead.`,
    );
  }
  const wallet = new MeshWallet({
    networkId: 0,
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
    0,
  );
  return { wallet, address, keyHash: pubKeyHash, enterpriseAddress };
}

// ------------------------------------------------------- the transaction route

/**
 * How many times the chain's transaction route is asked for one transaction, and
 * how long each attempt is given before it is abandoned.
 *
 * MeshJS's provider retries a failed `/txs/{hash}/utxos` **without bound**, so a
 * transaction the route does not know hangs its caller for as long as the
 * process lives. That is not hypothetical: on preprod the address route reported
 * a UTxO for the flagship wallet whose transaction hash 404s (it was never in a
 * block), and the reader that picked it issued one request per block for eight
 * minutes without ever returning. A few bounded attempts turn that into an
 * error naming the out-ref.
 */
export const TX_FETCH_ATTEMPTS = 3;
export const TX_FETCH_TIMEOUT_MS = 5_000;

/** How the transaction route is asked: a few attempts, each bounded. */
export interface TxFetchPolicy {
  attempts?: number;
  timeoutMs?: number;
}

/**
 * The chain does not have the output that was asked for: either it does not know
 * the transaction at all, or the transaction has no output at that index. Both
 * mean the UTxO cannot be read or spent - as opposed to a transport failure,
 * which is nobody's fault and is surfaced as itself.
 */
export class PhantomUtxo extends Error {}

/**
 * The outputs of `txHash` through the chain's **transaction** route, bounded.
 *
 * `what` names the output the caller is after, so the failure can name it: a
 * caller that only knows it is missing a UTxO cannot say which one, and the one
 * thing a reader of this error needs is the out-ref that is not real.
 */
export async function txOutputs(
  provider: ChainProvider,
  txHash: string,
  what: string,
  policy: TxFetchPolicy = {},
): Promise<UTxO[]> {
  const attempts = policy.attempts ?? TX_FETCH_ATTEMPTS;
  const timeoutMs = policy.timeoutMs ?? TX_FETCH_TIMEOUT_MS;
  let last: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await withDeadline(provider.fetchUTxOs(txHash), timeoutMs);
    } catch (err) {
      last = err;
    }
  }
  throw new PhantomUtxo(
    `the chain's transaction route does not know ${what}: ${attempts} attempt(s) of ` +
      `${timeoutMs} ms each never answered for transaction ${txHash} ` +
      `(${describeError(last)})`,
  );
}

/**
 * The UTxO at `input`, re-read through the **transaction** route.
 *
 * Yaci's address route reports a `dataHash` for an inline-datum output that is
 * not the hash of the datum it reports in the same answer, and MeshJS refuses
 * any UTxO whose `dataHash` and `plutusData` disagree - so a UTxO read by
 * address cannot be spent. The transaction route reports no `dataHash` at all,
 * which is why every UTxO about to become an input is re-read here - and why a
 * reader that picked a UTxO off the address route has to come through here to
 * get a datum it can decode.
 */
export async function utxoOf(
  provider: ChainProvider,
  input: TxInput,
  policy: TxFetchPolicy = {},
): Promise<UTxO> {
  const outRef = `${input.txHash}#${input.outputIndex}`;
  const outs = await txOutputs(provider, input.txHash, outRef, policy);
  const found = outs.find((u) => u.input.outputIndex === input.outputIndex);
  if (found === undefined) {
    throw new PhantomUtxo(`no output ${outRef} in the chain's answer`);
  }
  return found;
}

/** The output of `txHash` that sits at `scriptAddress`, through the transaction route. */
export async function scriptOutputOf(
  provider: ChainProvider,
  txHash: string,
  scriptAddress: string,
  policy: TxFetchPolicy = {},
): Promise<UTxO> {
  const outs = await txOutputs(provider, txHash, `the output at ${scriptAddress}`, policy);
  const found = outs.find((u) => u.output.address === scriptAddress);
  if (!found)
    throw new Error(`no script output at ${scriptAddress} in ${txHash}`);
  return found;
}

/**
 * The first UTxO among `candidates` that the chain's **transaction route**
 * vouches for, or `undefined` when the address route reported none at all.
 *
 * The address route can report an output the chain has never had: measured on
 * preprod, the flagship wallet's address answered with a UTxO whose transaction
 * hash 404s, and whose `dataHash` does not match the datum reported beside it. A
 * reader that takes the address route's first answer can therefore pick a UTxO
 * it can neither read nor spend - and, before `txOutputs` was bounded, one that
 * hung it forever. Phantoms are dropped, loudly, and the next candidate is
 * tried; when every candidate is a phantom the reader says so rather than
 * returning one, so the caller's own "not on-chain" message is reserved for the
 * case where the address route genuinely lists nothing.
 */
export async function confirmedUtxo(
  provider: ChainProvider,
  address: string,
  candidates: UTxO[],
  options: { log?: (message: string) => void; policy?: TxFetchPolicy } = {},
): Promise<UTxO | undefined> {
  if (candidates.length === 0) return undefined;
  let last: unknown;
  for (const utxo of candidates) {
    try {
      return await utxoOf(provider, utxo.input, options.policy);
    } catch (err) {
      if (!(err instanceof PhantomUtxo)) throw err;
      last = err;
      options.log?.(
        `  the address route reports ${utxo.input.txHash}#${utxo.input.outputIndex} at ` +
          `${address}, but the chain does not have it: skipping it`,
      );
    }
  }
  throw new PhantomUtxo(
    `none of the ${candidates.length} UTxO(s) the address route reports at ${address} ` +
      `is real: ${describeError(last).split("\n")[0]}`,
  );
}

// -------------------------------------------------------- sign and submit

/** Sign with `account` and submit through `provider`. */
export async function signAndSubmit(
  provider: ChainProvider,
  account: Account,
  tx: string,
): Promise<string> {
  return submitSignedTx(provider, account, await account.wallet.signTx(tx, true));
}

/**
 * Submit `signed`, through the wallet when it can submit and through the
 * provider otherwise.
 *
 * A Node `MeshWallet` was built with the same provider as its submitter, so the
 * two are the same call there; a browser wallet exposes only signing, so the
 * provider submits.
 */
async function submitSignedTx(
  provider: ChainProvider,
  signer: Account,
  signed: string,
): Promise<string> {
  return signer.wallet.submitTx !== undefined
    ? signer.wallet.submitTx(signed)
    : provider.submitTx(signed);
}

/** How many times a transaction is rebuilt around an input set the chain has moved on. */
export const SUBMIT_ATTEMPTS = 4;
/** How long the index is given to catch up with a spend before a rebuild. */
export const SUBMIT_SETTLE_MS = 5_000;

/** Is `txHash` readable off the chain (its outputs are queryable)? */
async function txLanded(provider: ChainProvider, txHash: string): Promise<boolean> {
  try {
    return (await provider.fetchUTxOs(txHash)).length > 0;
  } catch {
    return false;
  }
}

/**
 * Build, sign, submit and wait for one transaction, resolving the two meanings
 * of the node's "All inputs are spent".
 *
 * The node answers that for two different things: *this* transaction was already
 * included (a success - the hash it names is on-chain), or another transaction in
 * the mempool spent one of the same inputs first (a stale build - rebuild and
 * retry). The message cannot tell them apart, so the hash is computed from the
 * signed transaction **before** it is submitted and the chain is asked which one
 * it was. `BadInputsUTxO` is the same class of answer and is retried the same
 * way: the store behind `fetchAddressUTxOs` settles a block or two behind the
 * node, so a transaction built right after its predecessor can be handed inputs
 * that predecessor spent - waiting is what makes the rebuild land.
 *
 * `build` is called again on every attempt and must read its UTxOs from the
 * chain rather than from a wallet cache: the point of the retry is to build from
 * an input set the store has caught up with. Nothing else is retried - a bound
 * refusing, or a sizing failure, would fail the same way however long one waited.
 */
export async function landTx(
  provider: ChainProvider,
  label: string,
  /**
   * Called on every attempt with the chain clock read for **that** attempt.
   *
   * A rebuild is a *new* transaction, so its validity window has to be new too:
   * derive it from this clock (see `PartsFor`), never from a value captured
   * before the call. A builder that ignores the argument still gets the window
   * it asked for, and `buildWith` refuses to submit one that has passed.
   */
  build: (nowMs: number) => Promise<string>,
  signers: Account[],
  log: (message: string) => void = () => {},
): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    let hash: string | undefined;
    try {
      const nowMs = await chainNowMs(provider);
      let signed = await build(nowMs);
      for (const account of signers) {
        signed = await account.wallet.signTx(signed, true);
      }
      hash = resolveTxHash(signed);
      await submitSignedTx(provider, signers[0]!, signed);
      await waitForTx(provider, hash);
      return hash;
    } catch (err) {
      const message = describeError(err);
      const stale = /BadInputsUTxO|All inputs are spent/i.test(message);
      if (!stale || attempt >= SUBMIT_ATTEMPTS) throw err;
      if (hash !== undefined && (await txLanded(provider, hash))) {
        log(
          `${label}: the node called an input spent, but ${hash.slice(0, 16)}... ` +
            "is on-chain; taking it as landed",
        );
        return hash;
      }
      log(
        `${label}: an input is already spent and it is not this transaction's; ` +
          `waiting ${SUBMIT_SETTLE_MS / 1000} s and rebuilding ` +
          `(attempt ${attempt + 1} of ${SUBMIT_ATTEMPTS})`,
      );
      await sleep(SUBMIT_SETTLE_MS);
    }
  }
}

/** Sign with several accounts (partial signatures) and submit. */
export async function submitSigned(
  provider: ChainProvider,
  accounts: Account[],
  tx: string,
): Promise<string> {
  let signed = tx;
  for (const account of accounts) {
    signed = await account.wallet.signTx(signed, true);
  }
  return submitSignedTx(provider, accounts[0]!, signed);
}

// --------------------------------------------------------------- building

async function devnetTxBuilder(provider: ChainProvider): Promise<TxBuilder> {
  const slots = await devnetSlotConfig(provider);
  return new TxBuilder({
    network: customNetwork({
      networkId: 0,
      systemStart: slots.zeroTime,
      slotLengthMs: slots.slotLength,
      epochLength: slots.epochLength,
    }),
    provider,
  });
}

/**
 * The UTxOs a transaction may spend: everything the account holds **except the
 * reference scripts it has published**, which are ordinary UTxOs at the payer's
 * address carrying a `scriptRef`.
 *
 * A reference script is only worth anything while it stays unspent - it is what
 * every reference-witness spend of that wallet reads - and spending one costs
 * 50 ADA to publish again, plus every reference input that named it. Coin
 * selection has no idea (they are plain lovelace outputs to it), so they must
 * never reach it: every builder that takes a payer's UTxOs goes through here.
 */
export function spendableUtxos(utxos: UTxO[]): UTxO[] {
  return utxos.filter((utxo) => utxo.output.scriptRef === undefined);
}

/**
 * The provider a context names, with the chain's connection details attached.
 *
 * The entry points take a `ChainContext` (the driver's whole statement about the
 * chain); every flow below takes a provider. This is where the two meet: the
 * context's `storeUrl`, `txWaitMs` and `pollPhases` are put on the provider the
 * flow is handed, and never override one the provider already states.
 */
export function chainFor(ctx: ChainContext): ChainProvider {
  const provider = ctx.provider;
  provider.storeUrl ??= ctx.storeUrl;
  if (ctx.txWaitMs !== undefined) provider.txWaitMs ??= ctx.txWaitMs;
  if (ctx.pollPhases !== undefined) provider.pollPhases ??= ctx.pollPhases;
  return provider;
}

/** Build `parts` with `payer` paying and taking the change. */
export async function buildWith(
  provider: ChainProvider,
  payer: Account,
  parts: PartsInput,
  utxos?: UTxO[],
  /**
   * The chain clock this build is for. Given, a transaction whose validity
   * window has already passed is refused here rather than submitted: the
   * ledger's answer would be `OutsideValidityIntervalUTxO`, which names a slot
   * and not the parts that pinned it.
   */
  nowMs?: number,
): Promise<string> {
  const builder = await devnetTxBuilder(provider);
  const { tx, validity } = await builder.build(parts, {
    payer: {
      changeAddress: payer.address,
      utxos: spendableUtxos(utxos ?? (await payer.wallet.getUtxos())),
    },
  });
  const until = validity?.until;
  const at = nowMs ?? (until === undefined ? undefined : await chainNowMs(provider));
  if (at !== undefined && until !== undefined && until <= at) {
    throw new Error(
      `the transaction's validity ends at ${new Date(until).toISOString()}, ` +
        `which the chain's clock (${new Date(at).toISOString()}) has already ` +
        "passed: the parts pin a bound a rebuild cannot move - pass them as a " +
        "function of the clock so the window is re-derived",
    );
  }
  return tx;
}

/** An `Account` from a wallet, for a driver whose wallet has no key material. */
export async function accountOf(
  wallet: ChainWallet,
  networkId = 0,
): Promise<Account> {
  const address = await wallet.getChangeAddress();
  const { pubKeyHash } = deserializeAddress(address);
  return {
    wallet,
    address,
    keyHash: pubKeyHash,
    enterpriseAddress: serializeAddressObj(pubKeyAddress(pubKeyHash), networkId),
  };
}
