/**
 * The one case the browser may sign: an in-bounds rebalance.
 *
 * Everything else on the panel is an evaluation - a transaction handed to the
 * node's evaluator and never signed - and it has to stay that way: a transaction
 * the chain will refuse is not worth signing, and claiming one was sent would be
 * a lie. This module exists for the fourth case alone, and only when the demo's
 * operator keys were configured at build time.
 *
 * Why a bundle may hold them. The operators are the keys the deployment was
 * configured with - fixed throwaways, the same on every deployment - and what
 * they can do is bounded by the chain, not by trust: a spend they sign still has
 * to clear the recipient allow-list, the epoch caps and the fee terms, and the
 * treasury's balance is kept small. That is the product: an operator, even a
 * leaked one, moves funds only inside the bounds. Nothing here reaches for a key
 * that could move funds *outside* them, and with no keys configured the case is
 * evaluated and reported exactly as before.
 *
 * The discipline after signing is the same as before it: the transaction is
 * signed only once the ledger has accepted it, it is then submitted, and what is
 * reported is what the chain says *afterwards* - the tx hash, the block it landed
 * in, and the wallet's own accumulator read back from the chain.
 */
import { MeshWallet, deserializeAddress, pubKeyAddress, serializeAddressObj, type UTxO } from "@meshsdk/core";

import { CHAIN_URL, addressUtxos, chainHeaders } from "@/lib/chain";
import { DEVNET_MNEMONIC, DEVNET_NETWORK_ID } from "@/lib/devnet";
import { INDEX_NETWORK_ID } from "@/index-address.generated";
import type { ChainDao } from "@/lib/dao-read";
import {
  askLedger,
  budgetsFor,
  buildCase,
  readSpendContext,
  scriptNames,
  type LedgerVerdict,
} from "@/lib/spend-context";
import { lovelaceBound, periodStateOf, toMeshUtxo, type PeriodState } from "@/lib/spend";

/** One configured operator key: the wallet that signs, and who it is on chain. */
export type OperatorKey = {
  wallet: MeshWallet;
  address: string;
  keyHash: string;
};

/**
 * The deployment's epoch interval, when the build was told it.
 *
 * It is a compile-time parameter of the epoch-cap bounds, so no datum carries it
 * - and without it the period a spend is charged to can only be read off the
 * wallet's own accumulator, which names the *last* period it was charged to. A
 * submitted spend has to be charged to the period it lands in, so a deployment
 * that records the interval (`VITE_DEMO_EPOCH_INTERVAL_MS`) can be spent from at
 * any time, and one that does not can only be spent while its stored period is
 * still current.
 */
export function configuredIntervalMs(): number | undefined {
  const raw = import.meta.env.VITE_DEMO_EPOCH_INTERVAL_MS;
  const parsed = typeof raw === "string" ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * The addresses one operator key can hold and pay from, in the order a
 * deployment is likely to admit them.
 *
 * A bare 28-byte hash names a credential without its kind, and a deployment's
 * allow-list admits both readings of it - the enterprise key address and the
 * enterprise script address - so the enterprise form is the one a spend should
 * pay from and take its change to. The base address is tried after it, for a
 * deployment that admitted the full address instead.
 */
export function operatorAddresses(keyHash: string): string[] {
  const networkId = INDEX_NETWORK_ID === 1 ? 1 : 0;
  const enterprise = serializeAddressObj(pubKeyAddress(keyHash), networkId);
  return [enterprise];
}

/**
 * The mnemonics the build was given, in the order they were listed.
 *
 * `VITE_DEMO_OPERATOR_MNEMONICS` holds one or more BIP-39 phrases, comma
 * separated - the phrases the deployment itself was configured with, so the key
 * hashes they derive are the members the wallet config names. Empty when the
 * build was given none, which is the state the panel reports.
 */
export function configuredMnemonics(): string[] {
  const raw = import.meta.env.VITE_DEMO_OPERATOR_MNEMONICS;
  if (typeof raw !== "string" || raw.trim() === "") return [];
  return raw
    .split(",")
    .map((phrase) => phrase.trim())
    .filter((phrase) => phrase.length > 0);
}

/** Are the demo's operator keys in this build? */
export function demoKeysConfigured(): boolean {
  return configuredMnemonics().length > 0;
}

/** Each mnemonic as the key it derives - the same derivation the boot used. */
export async function operatorKeys(mnemonics: string[]): Promise<OperatorKey[]> {
  const keys: OperatorKey[] = [];
  for (const phrase of mnemonics) {
    const wallet = new MeshWallet({
      networkId: 0,
      key: { type: "mnemonic", words: phrase.split(/\s+/) },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    keys.push({ wallet, address, keyHash: deserializeAddress(address).pubKeyHash });
  }
  return keys;
}

/** What the panel shows after the in-bounds case has been put to the chain. */
export type SubmitOutcome =
  | { kind: "unconfigured" }
  | { kind: "failed"; reason: string }
  | { kind: "refused"; verdict: LedgerVerdict; reason: string }
  | {
      kind: "submitted";
      txHash: string;
      block: string | null;
      /** The accumulator the transaction was built against. */
      before: PeriodState;
      /** The accumulator read back from the chain after it landed. */
      after: PeriodState;
      payout: bigint;
      fee: bigint;
      verdict: LedgerVerdict;
    };

/**
 * A wallet's spendable UTxOs, or null when it holds none. Reference scripts are
 * excluded for the same reason the off-chain excludes them: they are ordinary
 * lovelace outputs to coin selection, and spending one takes away the script
 * every later reference-witness spend of that wallet needs.
 */
async function heldUtxos(address: string): Promise<UTxO[] | null> {
  try {
    const held = await addressUtxos(address, 1, true);
    const spendable = held.filter((utxo) => !utxo.reference_script_hash);
    return spendable.length === 0 ? null : spendable.map(toMeshUtxo);
  } catch {
    return null;
  }
}

/** The local devnet's own wallet - the address a devnet deployment is funded from. */
async function devnetWallet(): Promise<OperatorKey | null> {
  try {
    const wallet = new MeshWallet({
      networkId: DEVNET_NETWORK_ID,
      key: { type: "mnemonic", words: DEVNET_MNEMONIC },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    return { wallet, address, keyHash: deserializeAddress(address).pubKeyHash };
  } catch {
    return null;
  }
}

/** A transaction hash out of whatever a node answered with. */
function txHashOf(body: string): string | null {
  const trimmed = body.trim().replace(/^"|"$/g, "");
  return /^[0-9a-f]{64}$/i.test(trimmed) ? trimmed.toLowerCase() : null;
}

/**
 * Submit a signed transaction. Yaci Store takes the hex as `text/plain`;
 * Blockfrost's route refuses that with 415 and wants the CBOR itself, so the
 * first refusal of the body's type is answered with the other.
 */
async function submitTx(signed: string): Promise<string> {
  for (const contentType of ["text/plain", "application/cbor"]) {
    const res = await fetch(`${CHAIN_URL}/tx/submit`, {
      method: "POST",
      headers: chainHeaders({ "content-type": contentType }),
      body: signed,
    });
    const body = await res.text();
    if (res.ok) {
      const hash = txHashOf(body);
      if (hash === null) throw new Error(`the node accepted the transaction but named no hash: ${body.slice(0, 200)}`);
      return hash;
    }
    if (res.status !== 415) {
      throw new Error(`the node refused the transaction (HTTP ${res.status}): ${body.slice(0, 300)}`);
    }
  }
  throw new Error("the node refused the transaction's content type in both forms it accepts");
}

/** A pause, without a callback in the middle of the wait loop. */
function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/** Wait for the transaction to appear, and report the block it landed in. */
async function landedBlock(txHash: string): Promise<string | null> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const res = await fetch(`${CHAIN_URL}/txs/${txHash}`, { headers: chainHeaders() });
    if (res.ok) {
      const tx: unknown = await res.json();
      const height = tx !== null && typeof tx === "object" && "block_height" in tx ? tx.block_height : undefined;
      const block = tx !== null && typeof tx === "object" && "block" in tx ? tx.block : undefined;
      if (typeof height === "number") return String(height);
      if (typeof block === "string") return block;
      return "in a block";
    }
    await sleep(2_000);
  }
  throw new Error(`the transaction ${txHash} was accepted but had not appeared after 90 seconds`);
}

/** The wallet's own accumulator as the chain holds it right now. */
async function readAccumulator(dao: ChainDao): Promise<PeriodState> {
  const read = await readSpendContext(dao);
  if (!read.ok) throw new Error(read.reason);
  const bound = lovelaceBound(read.context.bounds);
  const state = bound === undefined ? undefined : periodStateOf(bound.state);
  if (state === undefined) throw new Error("the wallet datum carries no ADA accumulator to read back");
  return state;
}

/**
 * The fourth case, for real: evaluate, sign with the configured operators, submit,
 * wait, and read the accumulator back from the chain.
 *
 * The transaction is signed only after the ledger accepted it, so a refusal is
 * never signed; and the numbers reported afterwards are the chain's, never the
 * transaction's intent.
 */
export async function submitRebalance(dao: ChainDao, mnemonics?: string[]): Promise<SubmitOutcome> {
  const phrases = mnemonics ?? configuredMnemonics();
  if (phrases.length === 0) return { kind: "unconfigured" };

  let keys: OperatorKey[];
  try {
    keys = await operatorKeys(phrases);
  } catch (err) {
    return { kind: "failed", reason: `the configured mnemonics could not be read: ${messageOf(err)}` };
  }

  const members = new Set(dao.operators.members.map((m) => m.credential.toLowerCase()));
  const signers = keys.filter((key) => members.has(key.keyHash.toLowerCase()));
  if (signers.length < dao.operators.threshold) {
    return {
      kind: "failed",
      reason:
        `the configured keys clear ${signers.length} of the ${dao.operators.threshold} signatures this ` +
        `treasury needs: ${signers.length} of the ${keys.length} configured keys are members`,
    };
  }

  // Who pays. An operator whose key is configured and whose wallet holds ADA pays
  // for itself, and pays the payout back to the address the deployment's own
  // scripts were published from (which is the address every deployment
  // allow-lists). A local devnet has one more key in reach - the wallet its
  // deployment is funded from, whose phrase this build already carries for the
  // /wallet page. On preprod only the operator is available, which is why the
  // deployment has to fund one: the deployer's own key must never ship.
  // Every funded key this build can sign with is a candidate payer, tried in
  // order: which of them the deployment's allow-list admits is the chain's fact,
  // not this build's, so the ledger is asked and the first accepted payer wins.
  // Nothing is ever signed for a candidate the ledger refused.
  const candidates: { funder: OperatorKey; payer: { changeAddress: string; utxos: UTxO[] } }[] = [];
  for (const key of signers) {
    for (const address of [...operatorAddresses(key.keyHash), key.address]) {
      const held = await heldUtxos(address);
      if (held !== null) candidates.push({ funder: key, payer: { changeAddress: address, utxos: held } });
    }
  }
  if (candidates.length === 0) {
    const devnet = await devnetWallet();
    const held = devnet === null ? null : await heldUtxos(devnet.address);
    if (devnet !== null && held !== null) {
      candidates.push({ funder: devnet, payer: { changeAddress: devnet.address, utxos: held } });
    }
  }
  if (candidates.length === 0) {
    return {
      kind: "failed",
      reason:
        "none of the configured keys holds ADA to pay the fee: an operator signs with its own key, " +
        "and only operator keys are in this build, so the deployment has to fund one",
    };
  }

  let accepted: { funder: OperatorKey; payer: { changeAddress: string; utxos: UTxO[] } } | undefined;
  let built: Extract<Awaited<ReturnType<typeof buildCase>>, { ok: true }> | undefined;
  let verdict: LedgerVerdict | undefined;
  let last: { payer: string; verdict: LedgerVerdict } | undefined;
  for (const candidate of candidates) {
    const attempt = await buildCase(dao, "allowed", undefined, candidate.payer, configuredIntervalMs());
    if (!attempt.ok) return { kind: "failed", reason: attempt.reason };
    const answer = await askLedger(attempt.tx, scriptNames(attempt.context.bounds));
    if (answer.kind === "accepted") {
      accepted = candidate;
      built = attempt;
      verdict = answer;
      break;
    }
    last = { payer: candidate.payer.changeAddress, verdict: answer };
  }
  if (accepted === undefined || built === undefined || verdict === undefined) {
    return {
      kind: "refused",
      verdict: last?.verdict ?? { kind: "unreachable", answer: "no payer could be tried" },
      reason:
        `no funded key this build holds is admitted by the deployment's allow-list: the ledger ` +
        `refused every payer it was offered (last ${last?.payer ?? "none"})`,
    };
  }
  const payer = accepted.payer;
  const funder = accepted.funder;
  const witnessKeys = signers.includes(funder) ? signers : [...signers, funder];

  // The same transaction, with the budgets the node itself reported: the ledger
  // runs each script on what the transaction declares.
  const ready = await buildCase(dao, "allowed", budgetsFor(verdict, built.context.bounds), payer, configuredIntervalMs());
  if (!ready.ok) return { kind: "failed", reason: ready.reason };

  let signed = ready.tx;
  try {
    for (const key of witnessKeys) {
      signed = await key.wallet.signTx(signed, true);
    }
  } catch (err) {
    return { kind: "failed", reason: `the transaction could not be signed: ${messageOf(err)}` };
  }

  let txHash: string;
  let block: string | null;
  try {
    txHash = await submitTx(signed);
    block = await landedBlock(txHash);
  } catch (err) {
    return { kind: "failed", reason: messageOf(err) };
  }

  let after: PeriodState;
  try {
    after = await readAccumulator(dao);
  } catch (err) {
    return { kind: "failed", reason: `the transaction landed, but the counter could not be read back: ${messageOf(err)}` };
  }

  const beforeBound = lovelaceBound(ready.context.bounds);
  const before = beforeBound === undefined ? undefined : periodStateOf(beforeBound.state);
  if (before === undefined) return { kind: "failed", reason: "the wallet datum carries no ADA accumulator" };

  return {
    kind: "submitted",
    txHash,
    block,
    before,
    after,
    payout: ready.payout,
    fee: ready.fee,
    verdict,
  };
}

/** The message an error carries. */
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
