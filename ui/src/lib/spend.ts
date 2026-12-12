/**
 * The transaction context one treasury spend is built from.
 *
 * A port of `off-chain/scripts/treasury/assemble.ts`'s
 * `walletSpendPartsWithReferences` - the same parts, in the same order, so the
 * ledger evaluates exactly what the off-chain flows submit. The parts are
 * *data*: nothing here reads a chain, and nothing decides a verdict. The panel
 * hands them to MeshJS's builder and asks the ledger's evaluator.
 *
 * What the on-chain shape requires (see on-chain/lib/treasury/*.ak and the
 * library's `contracts_library/smart_wallet`):
 *
 *   - every spending bound is a **delegated withdraw-0 script**, so a spend
 *     must withdraw 0 from each bound's reward account - and the reward address
 *     is derived by the builder from the script's own credential;
 *   - the bounds and the wallet's own script are witnessed **by reference**, so
 *     each referenced UTxO is also a reference input (the ledger requires it);
 *   - the wallet's M-of-N config and the governed fee terms are read from their
 *     instances as reference inputs;
 *   - the spend consumes the wallet UTxO and must leave a continuation output
 *     at the same address carrying the wallet NFT and the next accumulators.
 *
 * The stateful bounds charge a spend to a fixed `[start, end)` period of the
 * deployment's epoch interval, which is a *script parameter* the chain does not
 * expose (see `spend-context.ts` for how the period is named without it).
 */
import {
  guard,
  mConStr,
  mConStr0,
  output,
  referenceInput,
  spend,
  validity,
  withdrawal,
  type Asset,
  type Data,
  type PartsInput,
  type UTxO,
} from "@meshsdk/core";

import type { ChainUtxo } from "@/lib/chain";
import type { DatumJson, WalletDatum } from "@/lib/decoders";

/** A redeemer's execution budget, in the units a node reports. */
export type RedeemerBudget = { mem: number; steps: number };

/** The budgets one transaction's redeemers declare, by the bound they belong to. */
export type RedeemerBudgets = {
  byHash: Map<string, RedeemerBudget>;
  wallet?: RedeemerBudget;
};

/** A Plutus script published as a reference-script UTxO. */
export type RefScript = { hash: string; utxo: UTxO };

/** MeshJS's UTxO, built from what the indexer returns. */
export function toMeshUtxo(utxo: ChainUtxo): UTxO {
  return {
    input: { txHash: utxo.tx_hash, outputIndex: utxo.output_index },
    output: {
      address: utxo.address ?? "",
      amount: assetsOf(utxo.amount),
      ...(utxo.inline_datum ? { plutusData: utxo.inline_datum } : {}),
      ...(utxo.script_ref ? { scriptRef: utxo.script_ref } : {}),
    },
  };
}

/**
 * One more CBOR byte string around `hex`, in hex.
 *
 * A port answers a script as its own bytes wrapped once; the ledger's script
 * hash is taken over exactly that wrapping, and MeshJS reads a script in the
 * twice-wrapped form. Written out rather than reached for through a `Buffer`,
 * which a browser bundle does not have.
 */
export function wrapCborBytes(hex: string): string {
  const length = hex.length / 2;
  const header =
    length < 24
      ? (0x40 + length).toString(16).padStart(2, "0")
      : length < 256
        ? `58${length.toString(16).padStart(2, "0")}`
        : `59${length.toString(16).padStart(4, "0")}`;
  return header + hex;
}

/**
 * A reference-script UTxO as MeshJS's `{ reference }` form needs it.
 *
 * `cbor` is the script's own bytes as the port answers them. MeshJS reads a
 * reference script as `[language, script]` - PlutusV3 is language 3 - with the
 * script wrapped once more, which is the shape its own provider produces and the
 * one whose hash matches the ledger's.
 */
export function toRefScript(hash: string, utxo: ChainUtxo, cbor: string): RefScript {
  const mesh = toMeshUtxo(utxo);
  return {
    hash,
    utxo: { ...mesh, output: { ...mesh.output, scriptRef: `8203${wrapCborBytes(cbor)}` } },
  };
}

/**
 * The budget every Plutus redeemer declares.
 *
 * The builder runs with evaluation off, because the answer the panel shows is
 * the ledger's own - so each redeemer has to state a budget itself. These are
 * generous per-redeemer figures whose sum stays inside the ledger's
 * per-transaction ceiling; nothing here is submitted, so the figures only have
 * to be well formed.
 */
const DECLARED_EX_UNITS = { mem: 1_000_000, steps: 1_000_000_000 };

/** What MeshJS needs to witness a script by reference (it reads the code back). */
export function refSource(ref: RefScript) {
  return { reference: ref.utxo, version: "V3" as const, scriptHash: ref.hash };
}

/** One bound as the wallet datum carries it: its script, and its own state. */
export type BoundRef = {
  hash: string;
  ref: RefScript;
  /** The deployment's word for this bound (labels file), when it has one. */
  label?: string;
  /** The `Data` the wallet datum stores under this bound's hash. */
  state: DatumJson;
};

/** Everything one spend is built from, all of it read off the chain. */
export type SpendContext = {
  /** The wallet UTxO the spend consumes, and the datum it carries. */
  wallet: { address: string; utxo: UTxO; datum: WalletDatum };
  /** The wallet's own script, published as a reference script. */
  walletRef: RefScript;
  /** The M-of-N config instance, read as a reference input. */
  config: UTxO;
  /** The governed fee-terms instance, read by the fee-rate cap. */
  settings: UTxO;
  /** Every bound the wallet datum lists, with its own state. */
  bounds: BoundRef[];
  /** Who pays the fee and receives the change. Never signs anything here. */
  payer: { address: string; utxos: UTxO[] };
};

/** The four things the panel can ask the chain about. */
export type SpendCase = "allowed" | "over-cap" | "unapproved" | "below-floor";

export type SpendAsk = {
  case: SpendCase;
  /** The single payment the spend makes, and where it goes. */
  payout: { address: string; lovelace: bigint };
  /** Key hashes the transaction declares as signers. */
  signers: string[];
};

/** MeshJS's value shape from the indexer's `{unit, quantity}` list. */
export function assetsOf(amount: { unit: string; quantity: string }[]): Asset[] {
  return amount.map(({ unit, quantity }) => ({ unit, quantity }));
}

/** `amount` with `subtract`'s quantities (summed per unit) removed. */
export function subtractAssets(amount: Asset[], subtract: Asset[]): Asset[] {
  return amount.map((a) => {
    const total = subtract
      .filter((x) => x.unit === a.unit)
      .reduce((acc, x) => acc + BigInt(x.quantity), 0n);
    return { unit: a.unit, quantity: (BigInt(a.quantity) - total).toString() };
  });
}

/** Plutus `Data` back from the JSON shape the decoders read. */
export function dataOf(json: DatumJson): Data {
  if ("int" in json) return BigInt(json.int);
  if ("bytes" in json) return json.bytes;
  if ("list" in json) return json.list.map(dataOf);
  if ("map" in json) {
    return new Map<Data, Data>(json.map.map(({ k, v }) => [dataOf(k), dataOf(v)]));
  }
  return mConStr(Number(json.constructor), json.fields.map(dataOf));
}

/** The wallet datum's `Data`: `Constr 0 [spenders, depositors]`, each a map. */
export function walletDatumData(d: WalletDatum): Data {
  const pairs = (scripts: { scriptHash: string; data: DatumJson }[]) =>
    new Map<Data, Data>(scripts.map((s) => [s.scriptHash, dataOf(s.data)]));
  return mConStr0([pairs(d.spenders), pairs(d.depositors)]);
}

/** The accumulator a stateful bound stores: `Constr 0 [period, acc_spend]`. */
export type PeriodState = { period: number; accSpend: bigint };

/** The period state a bound's datum entry carries, when it is a stateful one. */
export function periodStateOf(state: DatumJson): PeriodState | undefined {
  if (!("fields" in state) || state.fields.length !== 2) return undefined;
  const [period, acc] = state.fields;
  if (period === undefined || acc === undefined) return undefined;
  if (!("int" in period) || !("int" in acc)) return undefined;
  return { period: Number(period.int), accSpend: BigInt(acc.int) };
}

/**
 * The period a spend is charged to: the end (POSIX ms) of the period the
 * wallet's accumulators already belong to, taken from the stateful bounds. A
 * period of `0` means no spend has ever been charged, and the boundary of the
 * current period is not derivable from the chain - the caller says so.
 */
export function chargedPeriod(bounds: BoundRef[]): number {
  return bounds.reduce((end, bound) => {
    const state = periodStateOf(bound.state);
    return state !== undefined && state.period > end ? state.period : end;
  }, 0);
}

/**
 * The bound whose accumulator counts lovelace: the one the deployment labels as
 * the ADA epoch cap, else the first accumulator the datum lists.
 *
 * The fallback is the reader's own rule for the page's "this epoch's spend", so
 * the panel and the page never disagree about which accumulator is the epoch's
 * ADA spend. The deployment writes the ADA cap first among the stateful bounds,
 * and the wallet datum keeps the order the deployment attached them in.
 */
export function lovelaceBound(bounds: BoundRef[]): BoundRef | undefined {
  const stateful = bounds.filter((bound) => periodStateOf(bound.state) !== undefined);
  return stateful.find((bound) => /\bada\b/i.test(bound.label ?? "")) ?? stateful[0];
}

/**
 * The wallet's continuation datum: the same bounds, with the lovelace
 * accumulator charged the ADA this spend moves.
 *
 * Every other bound is left exactly as the input datum carries it - the
 * stateless ones store a constant, and a per-asset cap stores the quantity of
 * *its* asset, which an ADA-only payout does not move. The period is the one the
 * transaction's validity window lies in, so the script's `same_period` and
 * `next.period == period` both hold.
 *
 * A wallet whose datum carries no accumulator at all (no epoch cap bound) keeps
 * its datum verbatim: there is nothing to charge.
 */
export function nextDatum(
  datum: WalletDatum,
  bounds: BoundRef[],
  charge: { period: number; lovelace: bigint },
): { ok: true; value: WalletDatum } | { ok: false; reason: string } {
  const lovelace = lovelaceBound(bounds);
  if (lovelace === undefined) return { ok: true, value: datum };
  const state = periodStateOf(lovelace.state);
  if (state === undefined) {
    return { ok: false, reason: `the ADA bound ${lovelace.hash.slice(0, 12)}... carries no period state` };
  }
  // The accumulator is per period: charging a spend to the same period adds to
  // what it already spent, and charging one to a period the state does not name
  // starts that period's count. Both are the same rule the script enforces on the
  // continuation datum, which is why the period is carried alongside it.
  return {
    ok: true,
    value: {
      spenders: datum.spenders.map((spender) => {
        const held = periodStateOf(spender.data);
        if (held === undefined) return spender;
        // Every stateful bound moves to the period this spend is charged to. The
        // ADA cap counts what the spend moves; a per-asset cap counts its own
        // asset, which an ADA-only payout does not move - so on a roll it starts
        // from zero, and within a period it keeps what it had.
        const moved = spender.scriptHash === lovelace.hash ? charge.lovelace : 0n;
        // A bound the spend does not move and whose period is already the charged
        // one keeps exactly the datum it had: rewriting it would change bytes for
        // nothing, and the ledger compares what the continuation carries.
        if (charge.period === held.period && moved === 0n) return spender;
        const next: DatumJson = {
          constructor: 0n,
          fields: [
            { int: charge.period },
            { int: charge.period === held.period ? held.accSpend + moved : moved },
          ],
        };
        return { ...spender, data: next };
      }),
      depositors: datum.depositors,
    },
  };
}

/**
 * The validity window a spend is given, or why one cannot be named.
 *
 * A stateful bound charges the spend to the period its validity window lies in
 * and demands the continuation datum name that same period, so the window has to
 * sit inside one period. The wallet's own datum names the last period it was
 * charged to - a multiple of the deployment's epoch interval - and any window in
 * the last slot of that period is inside it whatever the interval is, which is
 * what makes a spend buildable without the interval (a script parameter the
 * chain does not carry). A wallet that has never been charged names no
 * boundary, and the caller says so rather than guessing one.
 */
export function windowFor(
  bounds: BoundRef[],
  now: number,
  intervalMs?: number,
): { ok: true; validFrom: number; validUntil: number; period: number } | { ok: false; reason: string } {
  // The interval is a script parameter, and no datum carries it - so when the
  // deployment records it, use it: the period a spend is charged to is then the
  // one *now* falls in, which is what a submitted transaction needs (its validity
  // window has to contain the current slot).
  if (intervalMs !== undefined && intervalMs > 0) {
    const current = (Math.floor(now / intervalMs) + 1) * intervalMs;
    return { ok: true, validFrom: current - intervalMs, validUntil: current, period: current };
  }
  const period = chargedPeriod(bounds);
  if (period > 0) return { ok: true, validFrom: period - 1000, validUntil: period, period };
  if (bounds.every((bound) => periodStateOf(bound.state) === undefined)) {
    return { ok: true, validFrom: now - 1000, validUntil: now, period: 0 };
  }
  return {
    ok: false,
    reason:
      "this wallet's epoch accumulators have never been charged, so the period a spend is " +
      "charged to cannot be named: its boundary is a multiple of the deployment's epoch " +
      "interval, which is a script parameter and not in any datum",
  };
}

/**
 * The parts one spend is made of. Every bound in the datum must be published as
 * a reference script, or the wallet cannot invoke it: a missing one is an error
 * here, before anything is built.
 */
export function spendParts(p: {
  context: SpendContext;
  /**
   * The execution budgets a node reported for this very transaction. A submit
   * needs them (the ledger runs each script on what it declares); an evaluation
   * does not, and gets the generous snapshot below.
   */
  budgets?: RedeemerBudgets;
  /** The datum the continuation output carries. */
  datum: WalletDatum;
  payout: { address: string; lovelace: bigint };
  /** The wallet's own change, with the payout removed. */
  change: Asset[];
  signers: string[];
  validFrom: number;
  validUntil: number;
}): PartsInput {
  const covered = new Set(p.context.bounds.map((b) => b.hash));
  for (const { scriptHash } of p.context.wallet.datum.spenders) {
    if (!covered.has(scriptHash)) {
      throw new Error(
        `missing reference script for bound ${scriptHash}: every bound the wallet datum ` +
          `lists must be published as a reference script so it can run`,
      );
    }
  }

  return [
    p.signers.map((keyHash) => guard.pubKey({ keyHash })),
    p.context.bounds.map((bound) =>
      withdrawal.plutus({
        script: refSource(bound.ref),
        redeemer: { data: mConStr0([]), exUnits: p.budgets?.byHash.get(bound.hash) ?? DECLARED_EX_UNITS },
        amount: 0n,
        // Named so a refusal names the bound that refused it.
        label: bound.label ?? bound.hash.slice(0, 12),
      }),
    ),
    validity({ from: p.validFrom, until: p.validUntil }),
    spend.plutus({
      utxo: p.context.wallet.utxo,
      script: refSource(p.context.walletRef),
      redeemer: { data: mConStr0([]), exUnits: p.budgets?.wallet ?? DECLARED_EX_UNITS },
    }),
    referenceInput({ utxo: p.context.config }),
    referenceInput({ utxo: p.context.settings }),
    referenceInput({ utxo: p.context.walletRef.utxo }),
    ...p.context.bounds.map((bound) => referenceInput({ utxo: bound.ref.utxo })),
    output({ address: p.payout.address, value: [{ unit: "lovelace", quantity: p.payout.lovelace.toString() }] }),
    output({
      label: "wallet",
      address: p.context.wallet.address,
      value: p.change,
      datum: { type: "inline", data: walletDatumData(p.datum) },
    }),
  ] as PartsInput;
}
