/**
 * Reading a deployment back off the chain.
 *
 * A re-run must adopt what is already there rather than mint a duplicate: a
 * deployment is ~ten transactions and hundreds of ADA, and on a public network
 * each run is expensive. Everything a deployment produced is a pure function of
 * the UTxOs it was seeded from, so it is all *recomputable* - the work is
 * finding those seeds, which the chain holds in the launch transactions.
 *
 * This module is the raw reads and the datum decoders that recovery needs, and
 * nothing about deployments: the transaction history a funding address touched,
 * one transaction's own inputs and outputs, and the handful of on-chain datums
 * (`SettingsDatum` and the values our instances store in it) a caller has to
 * recognise to know which UTxO is which.
 *
 * The chain seam is the same `STORE_URL` the rest of the off-chain code uses, so
 * these are plain Blockfrost routes: `/addresses/{a}/transactions` and
 * `/txs/{h}/utxos` answer the same shape from the local Yaci store and from
 * Demeter's preprod port.
 */

import { type ProposalTimingConfig } from "@contracts-library/meshjs";
import { type Data, deserializeDatum, type TxInput, type UTxO } from "@meshsdk/core";

import { type ChainProvider, describeError, storeUrlOf } from "./chain.js";

/** One spent input, in the store's own shape: the out-reference, and its address. */
export interface RawInput extends TxInput {
  /** Where the spent UTxO sat - what tells an instance's own continuation apart. */
  address?: string;
}

/** One transaction's inputs and outputs, as the store reports them. */
export interface TxIo {
  inputs: RawInput[];
  outputs: RawOutput[];
}

/** A transaction output in the store's own shape (snake_case, hex amounts). */
export interface RawOutput {
  address?: string;
  amount?: { unit: string; quantity: string }[];
  /** The output's inline datum, hex-encoded Plutus Data, when it has one. */
  inlineDatum?: string;
}

interface RawTxIo {
  inputs?: { tx_hash?: string; output_index?: number; address?: string }[];
  outputs?: {
    address?: string;
    amount?: { unit?: string; quantity?: string }[];
    inline_datum?: string | null;
  }[];
}

/** `deserializeDatum`'s JSON form: a Constr, a map, a list, bytes or an int. */
type DatumJson = Record<string, unknown>;

/** `data` as a `Constr`, or null when it is not one. */
export function asConstr(data: unknown): { constructor: number; fields: unknown[] } | null {
  if (typeof data !== "object" || data === null) return null;
  const d = data as DatumJson;
  // `Object.hasOwn`, not `d.constructor`: every plain object has one inherited
  // from Object, so a Map node would otherwise read as a constructor.
  if (!Object.hasOwn(d, "constructor") || !Array.isArray(d.fields)) return null;
  return { constructor: Number(d.constructor), fields: d.fields };
}

/** `data` as a byte string (lower-case hex), or null. */
export function asBytes(data: unknown): string | null {
  if (typeof data === "string") return data.toLowerCase();
  if (typeof data !== "object" || data === null) return null;
  const d = data as DatumJson;
  if (!Object.hasOwn(d, "bytes") || typeof d.bytes !== "string") return null;
  return d.bytes.toLowerCase();
}

/** `data` as an integer, or null. */
export function asInt(data: unknown): number | null {
  if (typeof data === "number") return data;
  if (typeof data !== "object" || data === null) return null;
  const d = data as DatumJson;
  if (!Object.hasOwn(d, "int")) return null;
  const value = Number(d.int);
  return Number.isFinite(value) ? value : null;
}

/**
 * `data` as a list of items, or null.
 *
 * MeshJS spells a nested list `{list: [...]}` (a Constr's own `fields` are a
 * plain array), so both spellings are accepted here.
 */
export function asList(data: unknown): unknown[] | null {
  if (Array.isArray(data)) return data;
  if (typeof data !== "object" || data === null) return null;
  const d = data as DatumJson;
  return Array.isArray(d.list) ? (d.list as unknown[]) : null;
}

/** `data` as a Plutus map of `{k, v}` pairs, or null. */
export function asMap(data: unknown): { k: unknown; v: unknown }[] | null {
  if (typeof data !== "object" || data === null) return null;
  const d = data as DatumJson;
  return Array.isArray(d.map) ? (d.map as { k: unknown; v: unknown }[]) : null;
}

/**
 * The same value in the transaction builder's schema.
 *
 * `deserializeDatum` yields the JSON schema - `{constructor, fields}` with
 * `{int}` and `{bytes}` leaves. The builder's `Data` is a different one:
 * `{alternative, fields}`, bare integers, bare hex byte strings, arrays for
 * lists and `Map`s for maps. The two are not interchangeable, and the failure
 * lands far from the mistake: the builder reads `alternative` off a JSON-shaped
 * node, finds `undefined`, and `BigInt(undefined)` throws "Cannot convert
 * undefined to a BigInt" from inside MeshJS's `toPlutusData`.
 *
 * Needed wherever a datum read off the chain is written back into a
 * transaction. `Propose` carries the settings `current` it must leave
 * untouched, so that value has to survive the trip through the builder.
 */
export function toMeshData(value: unknown): Data {
  if (typeof value === "number" || typeof value === "bigint") return value;
  if (typeof value === "string") return value.toLowerCase();
  if (Array.isArray(value)) return value.map(toMeshData);
  if (value instanceof Map) {
    const map = new Map<Data, Data>();
    for (const [key, item] of value) map.set(toMeshData(key), toMeshData(item));
    return map;
  }
  if (typeof value !== "object" || value === null) {
    throw new Error(`not a Plutus datum node: ${String(value)}`);
  }
  const node = value as DatumJson;
  const own = (key: string): unknown => (Object.hasOwn(node, key) ? node[key] : undefined);
  const int = own("int");
  if (int !== undefined) return typeof int === "bigint" ? int : BigInt(String(int));
  const bytes = own("bytes");
  if (bytes !== undefined) return String(bytes).toLowerCase();
  const list = asList(node);
  if (list !== null) return list.map(toMeshData);
  const map = asMap(node);
  if (map !== null) {
    const out = new Map<Data, Data>();
    for (const { k, v } of map) out.set(toMeshData(k), toMeshData(v));
    return out;
  }
  const alternative = own("alternative") ?? own("constructor");
  const fields = own("fields");
  if (alternative === undefined || !Array.isArray(fields)) {
    throw new Error(`not a Plutus datum node: ${JSON.stringify(node).slice(0, 120)}`);
  }
  return { alternative: Number(alternative), fields: fields.map(toMeshData) };
}

/** A `SettingsDatum`: `Constr 0 [current, Option<Data>, Option<Int>]`. */
export interface SettingsDatumValue {
  current: unknown;
  /** The queued value, or null when nothing is queued. */
  next: unknown | null;
  nextApply: number | null;
}

/** Decode a settings instance's inline datum, or null when it is not one. */
export function decodeSettingsDatum(plutusData: string | undefined): SettingsDatumValue | null {
  if (plutusData === undefined || plutusData === "") return null;
  let decoded: unknown;
  try {
    decoded = deserializeDatum(plutusData);
  } catch {
    return null;
  }
  const constr = asConstr(decoded);
  if (constr === null || constr.constructor !== 0 || constr.fields.length !== 3) return null;
  const [current, next, nextApply] = constr.fields;
  const nextConstr = asConstr(next);
  const queued = nextConstr !== null && nextConstr.constructor === 0 ? nextConstr.fields[0] : null;
  const applyConstr = asConstr(nextApply);
  return {
    current,
    next: queued,
    nextApply:
      applyConstr !== null && applyConstr.constructor === 0
        ? asInt(applyConstr.fields[0])
        : null,
  };
}

/**
 * The phase lengths a launched DAO settings instance enforces, off its
 * `SettingsDatum` (`current` -> `DaoSettings.timings`).
 *
 * They are part of the **deployed configuration**: the proposal validator
 * compares the `timing_config` a round hands it against the settings it reads,
 * so a round rebuilt from the chain must use the ones the instance carries
 * rather than whatever the local environment would default to. `dao-round.ts`
 * is where the two must agree.
 */
export function daoTimingsOf(
  settingsDatum: string | undefined,
): ProposalTimingConfig | null {
  const datum = decodeSettingsDatum(settingsDatum);
  const settings = datum === null ? null : asConstr(datum.current);
  if (settings === null || settings.constructor !== 0 || settings.fields.length !== 5) {
    return null;
  }
  const timings = asConstr(settings.fields[1]);
  if (timings === null || timings.constructor !== 0 || timings.fields.length !== 3) {
    return null;
  }
  const [draftLength, votingLength, tallyLength] = timings.fields.map((field) =>
    asInt(field),
  );
  if (draftLength == null || votingLength == null || tallyLength == null) return null;
  return { draftLength, votingLength, tallyLength };
}

/** A `WalletConfig`: `Constr 0 [members: [VKeyHash], threshold: Int]`. */
export function decodeWalletConfig(value: unknown): { members: string[]; threshold: number } | null {
  const constr = asConstr(value);
  if (constr === null || constr.constructor !== 0 || constr.fields.length !== 2) return null;
  const members = asList(constr.fields[0]);
  const threshold = asInt(constr.fields[1]);
  if (members === null || threshold === null) return null;
  const hashes: string[] = [];
  for (const member of members) {
    const hash = asBytes(member);
    if (hash === null) return null;
    hashes.push(hash);
  }
  return { members: hashes, threshold };
}

/** Our `TreasurySettings`: `Constr 0 [apply_delay, Constr 0 [beneficiary, rate]]`. */
export function decodeTreasurySettings(
  value: unknown,
): { applyDelayMs: number; beneficiary: string; rateBps: number } | null {
  const outer = asConstr(value);
  if (outer === null || outer.constructor !== 0 || outer.fields.length !== 2) return null;
  const applyDelayMs = asInt(outer.fields[0]);
  const fee = asConstr(outer.fields[1]);
  if (applyDelayMs === null || fee === null || fee.constructor !== 0 || fee.fields.length !== 2) {
    return null;
  }
  const beneficiary = asConstr(fee.fields[0]);
  const rateBps = asInt(fee.fields[1]);
  if (beneficiary === null || rateBps === null || beneficiary.fields.length !== 1) return null;
  const hash = asBytes(beneficiary.fields[0]);
  if (hash === null) return null;
  return { applyDelayMs, beneficiary: hash, rateBps };
}

/** A `WalletDatum`'s spenders: `Constr 0 [Pairs<ScriptHash, Data>, ...]`. */
export function decodeWalletSpenders(
  plutusData: string | undefined,
): { scriptHash: string; data: unknown }[] | null {
  if (plutusData === undefined || plutusData === "") return null;
  let decoded: unknown;
  try {
    decoded = deserializeDatum(plutusData);
  } catch {
    return null;
  }
  const constr = asConstr(decoded);
  if (constr === null || constr.constructor !== 0 || constr.fields.length < 1) return null;
  const pairs = asMap(constr.fields[0]);
  if (pairs === null) return null;
  const spenders: { scriptHash: string; data: unknown }[] = [];
  for (const pair of pairs) {
    const scriptHash = asBytes(pair.k);
    if (scriptHash === null) return null;
    spenders.push({ scriptHash, data: pair.v });
  }
  return spenders;
}

/**
 * The same Plutus data in the spelling a builder **writes**.
 *
 * `deserializeDatum` reads a datum into MeshJS's *JSON* schema - `{int: 30n}`,
 * `{bytes: 'abcd'}`, `{list: []}`, `{map: [{k, v}]}`, `{constructor, fields}` -
 * while a builder part serializes it from the *Mesh* schema, where a number (or
 * bigint) is an integer, a string is bytes, an array is a list, a `Map` is a
 * map, and a constructor is `{alternative, fields}`. So a datum that is read off
 * the chain and written back into a transaction has to pass through here - which
 * is exactly what a deposit into the treasury's wallet does, since the datum it
 * leaves behind has to be the one it just read.
 */
export function toBuilderData(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(toBuilderData);
  const json = value as Record<string, unknown>;
  if ("int" in json) return json.int;
  if ("bytes" in json) return json.bytes;
  if ("list" in json) return (json.list as unknown[]).map(toBuilderData);
  if ("map" in json) {
    return new Map(
      (json.map as { k: unknown; v: unknown }[]).map(({ k, v }) => [
        toBuilderData(k),
        toBuilderData(v),
      ]),
    );
  }
  if ("constructor" in json) {
    return {
      alternative: Number(json.constructor),
      fields: (json.fields as unknown[]).map(toBuilderData),
    };
  }
  return Object.fromEntries(Object.entries(json).map(([key, entry]) => [key, toBuilderData(entry)]));
}

/** The `(period, acc_spend)` a period-limit bound's own `Data` stores. */
export function decodePeriodState(
  data: unknown,
): { period: number; accSpend: number } | null {
  const constr = asConstr(data);
  if (constr === null || constr.constructor !== 0 || constr.fields.length !== 2) return null;
  const period = asInt(constr.fields[0]);
  const accSpend = asInt(constr.fields[1]);
  if (period === null || accSpend === null) return null;
  return { period, accSpend };
}

/** A settings datum whose `current` value is a registry map (not a config). */
export function isRegistryDatum(datum: SettingsDatumValue): boolean {
  return asMap(datum.current) !== null;
}

/**
 * The transaction hashes a funding address has been involved in, **newest
 * first** - the order the store reports them, which is the only ordering signal
 * the chain gives us for "which of several matching deployments is the latest".
 */
export async function funderTxHashes(
  provider: ChainProvider,
  address: string,
  limit: number,
): Promise<string[]> {
  // The store pages 100 at a time (Blockfrost's cap), so a caller asking for
  // more than that has to walk the pages - one request each.
  const storeUrl = storeUrlOf(provider);
  const hashes: string[] = [];
  for (let page = 1; hashes.length < limit; page += 1) {
    const count = Math.min(100, limit - hashes.length);
    const res = await fetch(
      `${storeUrl}addresses/${address}/transactions?count=${count}&page=${page}`,
    );
    if (!res.ok) throw new Error(`/addresses/.../transactions failed: HTTP ${res.status}`);
    const list: unknown = await res.json();
    if (!Array.isArray(list) || list.length === 0) break;
    for (const entry of list) {
      const hash = (entry as { tx_hash?: unknown }).tx_hash;
      if (typeof hash === "string") hashes.push(hash);
    }
  }
  return hashes.slice(0, limit);
}

/** One of the three Plutus languages a deployed script can be in. */
export type ScriptVersion = "V1" | "V2" | "V3";

/** A CBOR byte reader over a hex string, for the script encodings below. */
function reader(hex: string): {
  byte: () => number;
  length: (first: number) => number;
  take: (bytes: number) => string;
} {
  let i = 0;
  const byte = (): number => {
    const value = Number.parseInt(hex.slice(i, i + 2), 16);
    if (Number.isNaN(value)) throw new Error(`truncated CBOR: ${hex.slice(0, 24)}...`);
    i += 2;
    return value;
  };
  const length = (first: number): number => {
    if (first === 0x58) return byte();
    if (first === 0x59) return (byte() << 8) | byte();
    if (first === 0x5a) return ((byte() << 24) | (byte() << 16) | (byte() << 8) | byte()) >>> 0;
    throw new Error(`unexpected CBOR length byte 0x${first.toString(16)}`);
  };
  const take = (bytes: number): string => {
    const code = hex.slice(i, i + bytes * 2);
    if (code.length !== bytes * 2) {
      throw new Error(`truncated CBOR: wanted ${bytes} bytes, got ${code.length / 2}`);
    }
    return code;
  };
  return { byte, length, take };
}

/**
 * The Plutus script inside a UTxO's `scriptRef`: `[version, code]`, either bare
 * (`82 02 59…`) or wrapped in tag 24 (`d8 18 59…`), the two encodings the ledger
 * and MeshJS use. Throws on anything else - some providers report the reference
 * script's *hash* in this field, which is not a script.
 */
export function scriptRefCode(cbor: string): { code: string; version: ScriptVersion } {
  const r = reader(cbor);
  const first = r.byte();
  const array = first === 0xd8 ? (r.byte(), r.byte(), r.byte()) : first;
  if (array !== 0x82) throw new Error(`unexpected script CBOR 0x${first.toString(16)}`);
  const version = r.byte();
  const name = (["V1", "V2", "V3"] as const)[version - 1];
  if (name === undefined) throw new Error(`unexpected script version ${version}`);
  return { code: r.take(r.length(r.byte())), version: name };
}

/**
 * A deployed script, by hash: the store's own hash-to-code mapping, from
 * `GET /scripts/{hash}` (the language) and `/scripts/{hash}/cbor` (the code, as
 * a bare `58/59/5a` byte string).
 *
 * This is the way back to a script's bytes when the provider does not hand its
 * reference script back with the UTxO it is published on - Blockfrost does not -
 * and a treasury wallet's hash is its address's own payment credential, so it is
 * known without reconstructing the parameters the deployment was built from.
 */
export async function scriptByHash(
  provider: ChainProvider,
  hash: string,
): Promise<{ code: string; version: ScriptVersion }> {
  const storeUrl = storeUrlOf(provider);
  const [infoRes, cborRes] = await Promise.all([
    fetch(`${storeUrl}scripts/${hash}`),
    fetch(`${storeUrl}scripts/${hash}/cbor`),
  ]);
  if (!infoRes.ok) throw new Error(`/scripts/${hash} failed: HTTP ${infoRes.status}`);
  if (!cborRes.ok) throw new Error(`/scripts/${hash}/cbor failed: HTTP ${cborRes.status}`);
  const info = (await infoRes.json()) as { type?: unknown };
  const body = (await cborRes.json()) as { cbor?: unknown };
  const type = typeof info.type === "string" ? info.type.toLowerCase() : "";
  const version = { plutusv1: "V1", plutusv2: "V2", plutusv3: "V3" }[
    type as "plutusv1" | "plutusv2" | "plutusv3"
  ] as ScriptVersion | undefined;
  if (version === undefined) {
    throw new Error(`/scripts/${hash} answered with type ${JSON.stringify(info.type)}`);
  }
  if (typeof body.cbor !== "string") {
    throw new Error(`/scripts/${hash}/cbor did not answer with CBOR`);
  }
  const r = reader(body.cbor);
  return { code: r.take(r.length(r.byte())), version };
}

/** One transaction's inputs and outputs. */
export async function fetchTxIo(
  provider: ChainProvider,
  txHash: string,
): Promise<TxIo> {
  const res = await fetch(`${storeUrlOf(provider)}txs/${txHash}/utxos`);
  if (!res.ok) throw new Error(`/txs/${txHash}/utxos failed: HTTP ${res.status}`);
  const body = (await res.json()) as RawTxIo;
  const inputs: RawInput[] = [];
  for (const input of body.inputs ?? []) {
    if (typeof input.tx_hash === "string" && typeof input.output_index === "number") {
      inputs.push({
        txHash: input.tx_hash,
        outputIndex: input.output_index,
        address: input.address,
      });
    }
  }
  const outputs: RawOutput[] = (body.outputs ?? []).map((output) => ({
    address: output.address,
    amount: (output.amount ?? [])
      .filter((a) => typeof a.unit === "string" && typeof a.quantity === "string")
      .map((a) => ({ unit: a.unit!, quantity: a.quantity! })),
    inlineDatum: output.inline_datum ?? undefined,
  }));
  return { inputs, outputs };
}

/** The funder's UTxOs at `address`, as the store reports them. */
export async function rawAddressUtxos(
  provider: ChainProvider,
  address: string,
): Promise<RawOutput[]> {
  const res = await fetch(`${storeUrlOf(provider)}addresses/${address}/utxos`);
  if (!res.ok) throw new Error(`/addresses/${address}/utxos failed: HTTP ${res.status}`);
  const list: unknown = await res.json();
  if (!Array.isArray(list)) return [];
  return (list as RawTxIo["outputs"])!.map((output) => ({
    address: output?.address,
    amount: (output?.amount ?? [])
      .filter((a) => typeof a.unit === "string" && typeof a.quantity === "string")
      .map((a) => ({ unit: a.unit!, quantity: a.quantity! })),
    inlineDatum: output?.inline_datum ?? undefined,
  }));
}

/** `utxo.output.plutusData`, for the chain reads that go through the provider. */
export const inlineDatumOf = (utxo: UTxO): string | undefined => utxo.output.plutusData;

/** One line of a failed recovery, naming what could not be found. */
export class RecoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecoveryError";
  }
}

/** `describeError` for a recovery failure, kept here so callers stay uniform. */
export const recoveryMessage = (err: unknown): string => describeError(err);
