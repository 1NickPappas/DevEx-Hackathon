/**
 * The chain side of a treasury spend: the context `spend.ts` builds from, read
 * fresh from the directory entry, and the one call that asks the ledger what it
 * makes of the result.
 *
 * The entry names the treasury, its proposals, its vote validator and its two
 * settings instances; the transaction that minted the entry names the address
 * that funded the deployment, and that address is where every bound's reference
 * script and the wallet's own are published. Nothing here invents a script hash
 * or an address: a missing piece is an error with the reason, never a guess.
 *
 * Most of what this needs the page has already read — the entry, the treasury's
 * UTxOs, the config and fee-terms instances — and `chain.ts` caches every read,
 * so opening the panel costs two requests that the page did not make: the mint
 * transaction, and the payer's UTxOs.
 */
import {
  customNetwork,
  type UTxO,
  pubKeyAddress,
  resolveScriptHash,
  scriptAddress,
  serializeAddressObj,
  TxBuilder,
  YaciProvider,
} from "@meshsdk/core";

import { INDEX_ADDRESS, INDEX_NETWORK_ID, INDEX_POLICY } from "@/index-address.generated";
import {
  addressUtxos,
  allAddressUtxos,
  chainHeaders,
  CHAIN_URL,
  chainTip,
  scriptCbor,
  txUtxos,
  type ChainUtxo,
} from "@/lib/chain";
import { decodeIndexDatum, decodeWalletDatum, type IndexDatum, type WalletDatum } from "@/lib/decoders";
import type { ChainDao } from "@/lib/dao-read";
import {
  nextDatum,
  spendParts,
  subtractAssets,
  toMeshUtxo,
  toRefScript,
  windowFor,
  wrapCborBytes,
  type BoundRef,
  type RedeemerBudget,
  type RedeemerBudgets,
  type SpendCase,
  type SpendContext,
} from "@/lib/spend";

/** `stringToHex("treasury")` — the treasury NFT's asset name (`deploy.ts`). */
const TREASURY_NFT_NAME = "7472656173757279";

/** The ADA the plan's table spends on the allowed rebalance. */
export const REBALANCE_LOVELACE = 40_000_000n;

/** ADA a treasury spend always leaves at the wallet, above the tokens' own floor. */
const CONTINUATION_FLOOR = 5_000_000n;

/**
 * The recipient the "unapproved" case pays: a key hash nobody has ever named,
 * so the deployment's allow-list cannot contain it. The chain, not this file,
 * decides whether that is true.
 */
export const UNAPPROVED_KEY_HASH = "11".repeat(28);

/** The enterprise address a script hash lives at. */
function scriptAddr(hash: string): string {
  return serializeAddressObj(scriptAddress(hash), INDEX_NETWORK_ID);
}

/** The asset name under `policy` on one UTxO, or null when it holds none. */
function nameUnder(utxo: ChainUtxo, policy: string): string | null {
  for (const { unit } of utxo.amount) {
    if (unit.length > policy.length && unit.startsWith(policy)) return unit.slice(policy.length);
  }
  return null;
}

/** The message an error carries. */
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The published script's own bytes for `hash`, checked against the hash itself:
 * the ledger matches a reference witness by hash, so a port that answered with a
 * different script must stop the build rather than produce a transaction whose
 * script the chain will not find.
 */
async function publishedScript(hash: string): Promise<string> {
  const cbor = await scriptCbor(hash);
  // The ledger hashes the script's own bytes with its language tag in front;
  // MeshJS's resolver reads the twice-wrapped form and does exactly that.
  const resolved = resolveScriptHash(wrapCborBytes(cbor), "V3");
  if (resolved !== hash) {
    throw new Error(`the port's script for ${hash} hashes to ${resolved}`);
  }
  return cbor;
}

/** A read that produced the context, or the one fact that stopped it. */
export type ContextRead =
  | { ok: true; context: SpendContext; entry: IndexDatum }
  | { ok: false; reason: string };

/**
 * Read everything one spend of this treasury is built from. The wallet UTxO is
 * read fresh, so the accumulators the transaction charges are the ones on chain
 * right now.
 */
export async function readSpendContext(dao: ChainDao): Promise<ContextRead> {
  const indexAddress = INDEX_ADDRESS;
  const indexPolicy = INDEX_POLICY;
  if (indexAddress === null || indexPolicy === null) {
    return { ok: false, reason: "no blueprint was bundled, so the directory's address is unknown" };
  }
  if (dao.address.length === 0) {
    return { ok: false, reason: "this treasury has no address on chain" };
  }

  const entries = await addressUtxos(indexAddress, 1, true);
  const entryUtxo = entries.find((u) => nameUnder(u, indexPolicy) === dao.chain.entryName);
  if (entryUtxo === undefined || !entryUtxo.inline_datum) {
    return { ok: false, reason: "the directory entry for this DAO is no longer at the index address" };
  }
  const decodedEntry = decodeIndexDatum(entryUtxo.inline_datum);
  if (!decodedEntry.ok) {
    return { ok: false, reason: `the directory entry did not decode: ${decodedEntry.reason}` };
  }
  const entry = decodedEntry.value;

  // The wallet UTxO: the one at the treasury's address that carries its NFT.
  const treasuryUtxos = await addressUtxos(dao.address, 1, true);
  const nftUnit = entry.treasury + TREASURY_NFT_NAME;
  const walletUtxo = treasuryUtxos.find((u) => u.amount.some((a) => a.unit === nftUnit));
  if (walletUtxo === undefined || !walletUtxo.inline_datum) {
    return { ok: false, reason: "the treasury's wallet UTxO (the one holding its NFT) is not there" };
  }
  const decodedWallet = decodeWalletDatum(walletUtxo.inline_datum);
  if (!decodedWallet.ok) {
    return { ok: false, reason: `the wallet datum did not decode: ${decodedWallet.reason}` };
  }
  const wallet: WalletDatum = decodedWallet.value;

  // The transaction that minted the entry: its inputs name the deployment's payer.
  const mint = await txUtxos(entryUtxo.tx_hash);
  const payerAddress = mint.inputs[0]?.address;
  if (payerAddress === undefined || payerAddress.length === 0) {
    return { ok: false, reason: "the port did not say which address funded this deployment" };
  }
  const payerUtxos = await allAddressUtxos(payerAddress, 5, true);

  // Reference scripts are named by hash on the UTxOs that publish them.
  const published = new Map<string, ChainUtxo>();
  for (const utxo of payerUtxos) {
    const hash = utxo.reference_script_hash;
    if (typeof hash === "string" && hash.length > 0 && !published.has(hash)) {
      published.set(hash, utxo);
    }
  }

  const labels = new Map(dao.chain.bounds.map((b) => [b.scriptHash, b.label]));
  const bounds: BoundRef[] = [];
  const missing: string[] = [];
  for (const spender of wallet.spenders) {
    const utxo = published.get(spender.scriptHash);
    if (utxo === undefined) {
      missing.push(spender.scriptHash);
      continue;
    }
    let cbor: string;
    try {
      cbor = await publishedScript(spender.scriptHash);
    } catch (err) {
      return { ok: false, reason: messageOf(err) };
    }
    bounds.push({
      hash: spender.scriptHash,
      ref: toRefScript(spender.scriptHash, utxo, cbor),
      label: labels.get(spender.scriptHash),
      state: spender.data,
    });
  }
  if (missing.length > 0) {
    return {
      ok: false,
      reason:
        `no reference script is published for ${missing.length} of the wallet's ` +
        `${wallet.spenders.length} bounds (${missing.map((h) => h.slice(0, 12)).join(", ")})` +
        ` — payer ${payerAddress} has ${payerUtxos.length} UTxOs, ` +
        `${published.size} of them carrying a reference script: ${[...published.keys()].map((h) => h.slice(0, 12)).join(", ")}`,
    };
  }

  const walletRefUtxo = published.get(entry.treasury);
  if (walletRefUtxo === undefined) {
    return {
      ok: false,
      reason: `the wallet's own script (${entry.treasury.slice(0, 12)}...) is not published as a reference script`,
    };
  }
  let walletCbor: string;
  try {
    walletCbor = await publishedScript(entry.treasury);
  } catch (err) {
    return { ok: false, reason: messageOf(err) };
  }

  // The two instances the spend reads: the M-of-N config, and the fee terms.
  const configUtxo = (await addressUtxos(scriptAddr(entry.config)))[0];
  if (configUtxo === undefined) {
    return { ok: false, reason: "the wallet-config instance is not at its own address" };
  }
  const settingsUtxo = (await addressUtxos(scriptAddr(entry.settings)))[0];
  if (settingsUtxo === undefined) {
    return { ok: false, reason: "the fee-terms instance is not at its own address" };
  }

  return {
    ok: true,
    entry,
    context: {
      wallet: { address: dao.address, utxo: toMeshUtxo(walletUtxo), datum: wallet },
      walletRef: toRefScript(entry.treasury, walletRefUtxo, walletCbor),
      config: toMeshUtxo(configUtxo),
      settings: toMeshUtxo(settingsUtxo),
      bounds,
      payer: { address: payerAddress, utxos: payerUtxos.map(toMeshUtxo) },
    },
  };
}

/** What one ask is made of, plus the sentence that explains it on the page. */
export type CaseAsk =
  | { ok: true; ask: { payout: { address: string; lovelace: bigint }; signers: string[] }; note: string }
  | { ok: false; reason: string };

/**
 * The ask for one case, against this treasury's own state.
 *
 * The allowed case is the plan's table: 40 ADA to the address that funded the
 * deployment, which the boot names in the wallet's allow-list. The other three
 * change exactly one thing — the amount, the recipient, or how many of the
 * committee sign.
 *
 * The over-cap amount is the largest the wallet can move, or a margin over the
 * cap when the labels carry one: a payment that stays inside the wallet's
 * balance is one the treasury *could* have made, so the verdict is the bound's
 * and not the builder's.
 */
export function askFor(dao: ChainDao, context: SpendContext, kase: SpendCase): CaseAsk {
  const signers = dao.operators.members.map((m) => m.credential).filter((c) => c.length > 0);
  if (signers.length === 0) {
    return { ok: false, reason: "the config instance names no members, so nothing could sign" };
  }
  const payer = context.payer.address;
  const walletLovelace = context.wallet.utxo.output.amount
    .filter((a) => a.unit === "lovelace")
    .reduce((sum, a) => sum + BigInt(a.quantity), 0n);
  const movable = walletLovelace > CONTINUATION_FLOOR ? walletLovelace - CONTINUATION_FLOOR : 0n;
  if (movable <= 0n) {
    return { ok: false, reason: "the treasury holds no ADA above the floor a spend has to leave" };
  }

  const unapproved = serializeAddressObj(pubKeyAddress(UNAPPROVED_KEY_HASH), INDEX_NETWORK_ID);

  switch (kase) {
    case "allowed":
      return {
        ok: true,
        ask: { payout: { address: payer, lovelace: REBALANCE_LOVELACE }, signers },
        note: `${REBALANCE_LOVELACE / 1_000_000n} ADA to the address that funded the deployment, signed by all ${signers.length} members.`,
      };
    case "over-cap": {
      const cap = dao.bounds.adaEpochCap;
      const spent = dao.epoch.spentAda * 1_000_000;
      const target =
        cap > 0
          ? BigInt(Math.round(cap * 1_000_000 - spent)) + 1_000_000n
          : movable;
      const amount = target > movable ? movable : target;
      return {
        ok: true,
        ask: { payout: { address: payer, lovelace: amount }, signers },
        note:
          `${amount / 1_000_000n} ADA to the same recipient, signed by all ${signers.length} members — ` +
          (cap > 0
            ? `one ADA past what the ${cap} ADA epoch cap leaves unspent.`
            : `everything the wallet can move (its balance less the ${CONTINUATION_FLOOR / 1_000_000n} ADA a spend has to leave).`),
      };
    }
    case "unapproved":
      return {
        ok: true,
        ask: { payout: { address: unapproved, lovelace: REBALANCE_LOVELACE }, signers },
        note: `the same ${REBALANCE_LOVELACE / 1_000_000n} ADA, paid to an address the deployment never allow-listed.`,
      };
    case "below-floor":
      return {
        ok: true,
        ask: { payout: { address: payer, lovelace: REBALANCE_LOVELACE }, signers: signers.slice(0, 1) },
        note: `the same ${REBALANCE_LOVELACE / 1_000_000n} ADA, declared with 1 of the ${signers.length} members signing (the floor is ${dao.operators.threshold}).`,
      };
  }
}

/** One redeemer's budget, as the ledger reported it, named for the panel. */
export type LedgerBudget = { pointer: string; script: string; memory: number; steps: number };

/** A script the ledger refused, named for the panel. */
export type LedgerFailure = { pointer: string; script: string; message: string };

/** The ledger's answer about one built transaction. */
export type LedgerVerdict =
  | { kind: "accepted"; answer: string; budgets: LedgerBudget[] }
  | { kind: "refused"; answer: string; failures: LedgerFailure[] }
  | { kind: "unreachable"; answer: string };

/** The name the panel shows for the script a redeemer pointer names. */
export type ScriptName = (pointer: string) => string;

/**
 * The wallet's bounds in the order a node lists its withdrawals: by the reward
 * account's own bytes, which for one network's script credentials is the script
 * hashes' own order.
 */
export function ledgerOrder(bounds: BoundRef[]): BoundRef[] {
  return [...bounds].sort((a, b) => (a.hash < b.hash ? -1 : 1));
}

/**
 * The names a built transaction's redeemers are reported under.
 *
 * A node names a withdrawal by its index in the transaction's withdrawals map,
 * which the ledger orders by the reward account's own bytes - and every bound
 * here is a script credential on one network, so that order is the script
 * hashes' own. The panel's labels are attached in that order.
 */
export function scriptNames(bounds: BoundRef[]): ScriptName {
  const order = ledgerOrder(bounds);
  return (pointer) => {
    const [purpose, index] = pointer.split(":");
    if (purpose === "spend") return "the treasury's wallet script";
    if (purpose === "withdraw") {
      const bound = order[Number(index)];
      return bound === undefined ? `withdrawal ${index}` : (bound.label ?? `bound ${bound.hash.slice(0, 12)}`);
    }
    return pointer;
  };
}

/**
 * Ask the node itself: `POST /utils/txs/evaluate` runs the real scripts under the
 * real ledger rules and costs nothing. This is the only place a verdict comes
 * from, and where it cannot be asked the panel says exactly that.
 */
export async function askLedger(txHex: string, name: ScriptName): Promise<LedgerVerdict> {
  let res: Response;
  try {
    res = await fetch(`${CHAIN_URL}/utils/txs/evaluate`, {
      method: "POST",
      headers: chainHeaders({ "content-type": "application/cbor" }),
      body: txHex,
    });
  } catch (err) {
    return {
      kind: "unreachable",
      answer: `${CHAIN_URL}/utils/txs/evaluate could not be reached - ${messageOf(err)}`,
    };
  }

  return parseLedgerAnswer(await res.text(), res.ok, name);
}

/**
 * What one response body from the evaluator says, in the panel's terms.
 *
 * Split out from the request so the parsing is exercised against real answers: a
 * node's own JSON, and the error envelope a devnet's port wraps around it.
 */
export function parseLedgerAnswer(body: string, ok: boolean, name: ScriptName): LedgerVerdict {
  const answer = nodeAnswer(body);
  if (answer === undefined) {
    return { kind: "unreachable", answer: `the ledger's answer was not the JSON a node sends: ${body.slice(0, 200)}` };
  }
  const failures = failuresOf(answer, name);
  if (failures.length > 0 || !ok) return { kind: "refused", answer: body, failures };
  return { kind: "accepted", answer: body, budgets: budgetsOf(answer, name) };
}

/** One member of a JSON object, whatever shape it arrived in. */
function member(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object" || !(key in value)) return undefined;
  // A JSON object read back from a port: its members are what is being looked up.
  return (value as Record<string, unknown>)[key];
}

/**
 * The node's own answer out of a port's response body. A devnet's port wraps the
 * node's JSON in an error envelope's `message`; a hosted port answers with it.
 */
function nodeAnswer(body: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const wrapped = member(parsed, "message");
  if (typeof wrapped !== "string") return parsed;
  try {
    return JSON.parse(wrapped);
  } catch {
    return parsed;
  }
}

/** `spend:0`, `withdraw:2` - the pointer a node names a script by. */
function pointerOf(validator: unknown): string | undefined {
  const index = member(validator, "index");
  const purpose = member(validator, "purpose");
  if (typeof index !== "number" || typeof purpose !== "string") return undefined;
  return `${purpose}:${index}`;
}

/** The budgets a node's evaluation result carries, one per redeemer. */
function budgetsOf(answer: unknown, name: ScriptName): LedgerBudget[] {
  const evaluation = member(member(answer, "result"), "EvaluationResult");
  if (evaluation === null || typeof evaluation !== "object") return [];
  // A node's result: the pointer keys and their budgets are all this reads.
  const byPointer: Record<string, unknown> = evaluation as Record<string, unknown>;
  const budgets: LedgerBudget[] = [];
  for (const [pointer, budget] of Object.entries(byPointer)) {
    const memory = member(budget, "memory");
    const steps = member(budget, "steps");
    if (typeof memory === "number" && typeof steps === "number") {
      budgets.push({ pointer, script: name(pointer), memory, steps });
    }
  }
  return budgets;
}

/** The scripts a node's evaluation failure names, with the message it gave. */
function failuresOf(answer: unknown, name: ScriptName): LedgerFailure[] {
  const data = member(member(member(answer, "result"), "EvaluationFailure"), "data");
  if (!Array.isArray(data)) return [];
  const failures: LedgerFailure[] = [];
  for (const entry of data) {
    const pointer = pointerOf(member(entry, "validator"));
    if (pointer === undefined) continue;
    const message = member(member(entry, "error"), "message");
    failures.push({ pointer, script: name(pointer), message: typeof message === "string" ? message : "" });
  }
  return failures;
}

/**
 * The budgets an accepted answer reported, arranged for the parts: one per bound
 * hash, and one for the wallet's own script. A submit needs them - the ledger runs
 * each script on what the transaction declares - and they were reported for this
 * very transaction, so the rebuild is the same transaction with its budgets filled.
 */
export function budgetsFor(verdict: LedgerVerdict, bounds: BoundRef[]): RedeemerBudgets | undefined {
  if (verdict.kind !== "accepted") return undefined;
  const order = ledgerOrder(bounds);
  const byHash = new Map<string, RedeemerBudget>();
  let wallet: RedeemerBudget | undefined;
  for (const budget of verdict.budgets) {
    const [purpose, index] = budget.pointer.split(":");
    const size = { mem: budget.memory, steps: budget.steps };
    if (purpose === "spend") {
      wallet = size;
      continue;
    }
    if (purpose !== "withdraw") continue;
    const bound = order[Number(index)];
    if (bound !== undefined) byHash.set(bound.hash, size);
  }
  return { byHash, ...(wallet === undefined ? {} : { wallet }) };
}

/** One case, as the ledger answered it, with the words the panel shows for it. */
export type CaseOutcome =
  | { ok: true; note: string; payout: bigint; signers: number; verdict: LedgerVerdict }
  | { ok: false; reason: string };

/** Testnets run one-second slots, and their epochs are 432 000 of them. */
const SLOT_LENGTH_MS = 1000;
const EPOCH_LENGTH = 432_000;

/**
 * Build one case against the chain as it stands, then ask the ledger about it.
 *
 * The transaction is the shape the off-chain flows submit: the wallet's own
 * script and every bound witnessed by reference, one payout, and the wallet's
 * continuation datum. The builder runs with evaluation off, so the transaction
 * goes to the node as it is and the node's own answer - never a local one - is
 * what the panel shows.
 */
export type BuildOutcome =
  | {
      ok: true;
      /** The built transaction, unsigned. */
      tx: string;
      /** The chain state it was built against, for re-reading and for names. */
      context: SpendContext;
      note: string;
      payout: bigint;
      signers: string[];
      /** The fee the builder set, in lovelace. */
      fee: bigint;
    }
  | { ok: false; reason: string };

/**
 * Build one case against the chain as it stands.
 *
 * The transaction is the shape the off-chain flows submit: the wallet's own
 * script and every bound witnessed by reference, one payout, and the wallet's
 * continuation datum. Evaluation is off, so nothing local answers for the chain;
 * `budgets` fills the redeemers with what a node reported, which a submit needs.
 */
export async function buildCase(
  dao: ChainDao,
  kase: SpendCase,
  budgets?: RedeemerBudgets,
  payer?: { changeAddress: string; utxos: UTxO[] },
  intervalMs?: number,
): Promise<BuildOutcome> {
  const read = await readSpendContext(dao);
  if (!read.ok) return { ok: false, reason: read.reason };
  const { context } = read;

  const asked = askFor(dao, context, kase);
  if (!asked.ok) return { ok: false, reason: asked.reason };
  const held = context.wallet.utxo.output.amount.find((a) => a.unit === "lovelace");
  const balance = held === undefined ? 0n : BigInt(held.quantity);
  if (balance <= REBALANCE_LOVELACE) {
    return {
      ok: false,
      reason:
        `this treasury holds ${balance} lovelace, which cannot cover a ${REBALANCE_LOVELACE} ` +
        "lovelace payout - the case needs a treasury with something to move",
    };
  }
  const window = windowFor(context.bounds, Date.now(), intervalMs);
  if (!window.ok) return { ok: false, reason: window.reason };
  const datum = nextDatum(context.wallet.datum, context.bounds, {
    period: window.period,
    lovelace: asked.ask.payout.lovelace,
  });
  if (!datum.ok) return { ok: false, reason: datum.reason };

  const parts = spendParts({
    context,
    datum: datum.value,
    payout: asked.ask.payout,
    change: subtractAssets(context.wallet.utxo.output.amount, [
      { unit: "lovelace", quantity: asked.ask.payout.lovelace.toString() },
    ]),
    signers: asked.ask.signers,
    validFrom: window.validFrom,
    validUntil: window.validUntil,
    ...(budgets === undefined ? {} : { budgets }),
  });

  let tx: string;
  let fee: bigint;
  try {
    const tip = await chainTip();
    const builder = new TxBuilder({
      network: customNetwork({
        networkId: INDEX_NETWORK_ID === 1 ? 1 : 0,
        systemStart: tip.time * 1000 - tip.slot * SLOT_LENGTH_MS,
        slotLengthMs: SLOT_LENGTH_MS,
        epochLength: EPOCH_LENGTH,
      }),
      provider: new YaciProvider(CHAIN_URL),
      // The ledger is what answers; a local evaluator would answer instead.
      evaluator: null,
    });
    const built = await builder.build(parts, {
      payer: payer ?? { changeAddress: context.payer.address, utxos: context.payer.utxos },
    });
    tx = built.tx;
    fee = BigInt(built.fee);
  } catch (err) {
    return { ok: false, reason: `the transaction could not be built: ${messageOf(err)}` };
  }

  return {
    ok: true,
    tx,
    context,
    note: asked.note,
    payout: asked.ask.payout.lovelace,
    signers: asked.ask.signers,
    fee,
  };
}

/** Build one case, then ask the ledger what it makes of it. */
/**
 * The same case, signed by whoever the caller names, then put to the ledger.
 *
 * The signature is the visitor's own, added before the node is asked, so the
 * answer that comes back is about *their* transaction - which is why the panel
 * says whose signature it carries. A signer that declines returns the reason and
 * nothing is asked: an unsigned transaction is not presented as a signed one.
 */
export async function signAndAsk(
  dao: ChainDao,
  kase: SpendCase,
  sign: (tx: string) => Promise<string>,
): Promise<CaseOutcome> {
  const built = await buildCase(dao, kase);
  if (!built.ok) return { ok: false, reason: built.reason };
  let signed: string;
  try {
    signed = await sign(built.tx);
  } catch (err) {
    return { ok: false, reason: `the wallet did not sign: ${messageOf(err)}` };
  }
  if (signed === built.tx) {
    return { ok: false, reason: "the wallet returned the transaction unchanged, so nothing was signed" };
  }
  return {
    ok: true,
    note: built.note,
    payout: built.payout,
    signers: built.signers.length,
    verdict: await askLedger(signed, scriptNames(built.context.bounds)),
  };
}

export async function runCase(dao: ChainDao, kase: SpendCase): Promise<CaseOutcome> {
  const built = await buildCase(dao, kase);
  if (!built.ok) return { ok: false, reason: built.reason };
  return {
    ok: true,
    note: built.note,
    payout: built.payout,
    signers: built.signers.length,
    verdict: await askLedger(built.tx, scriptNames(built.context.bounds)),
  };
}
