/**
 * The DAO directory entry, read back off a chain.
 *
 * A deployment mints exactly one entry UTxO at the `treasury_index` policy's
 * own address, in the same transaction as the wallet NFT. That policy is
 * **parameterless**, so its hash - and the address every entry lives at - is
 * identical for every DAO this project has ever deployed. Discovery is
 * therefore one request with no wildcard, no key and no index service:
 *
 *   GET {BLOCKFROST}/addresses/{index_address}/utxos   -> one entry per DAO
 *
 * The address is never configured and never hard-coded: it is derived here from
 * `blueprint/plutus.json`, exactly as `dao-round.ts`'s `useValidator(name, [])`
 * does for a parameterless validator, so it cannot drift from the compiled
 * code. `ui/src/lib/` derives the same address from the same blueprint.
 *
 * An entry that fails to decode is **not** an error: the datum gained its sixth
 * field (`config`) after the first entries were minted, so a stale entry
 * carrying the old five-field shape is expected on a long-lived devnet and is
 * reported, not thrown on.
 *
 * See `on-chain/lib/treasury/index.ak` for the contract this reads.
 */

import {
  deserializeDatum,
  resolveScriptHash,
  serializePlutusScript,
  stringToHex,
  type PlutusScript,
  type UTxO,
} from "@meshsdk/core";

import { bundledBlueprint, type Blueprint } from "../contract.js";
import { type ChainProvider, describeError, NETWORK_ID, storeUrlOf } from "./chain.js";
import { useValidator } from "./dao-round.js";

/** The entry's minting policy, as the blueprint titles it. Zero parameters. */
export const INDEX_VALIDATOR = "treasury_index.treasury_index.mint";

/**
 * The treasury NFT's asset name: `hex("treasury")`. The entry's only on-chain
 * check is that this NFT is minted under the policy the entry names, so the
 * unit below is how the treasury's *address* is found from a hash.
 */
export const TREASURY_TOKEN_NAME = stringToHex("treasury");

/** What one entry publishes about one DAO: six fields, nothing else. */
export interface IndexDatum {
  /** Display label; the deployment writes `"<seedTxHash>#<index>"`. */
  id: string;
  /** The treasury wallet script hash (equal to the treasury NFT's policy). */
  treasury: string;
  /** The proposal validator's hash: one NFT per proposal lives under it. */
  proposalPolicy: string;
  /** The vote validator's hash. */
  vote: string;
  /** Our fee-terms settings instance's hash. */
  settings: string;
  /** The wallet-config settings instance's hash - where the operators live. */
  config: string;
}

/** The `treasury_index` policy, parameterised with nothing. */
export function indexScript(
  blueprint: Blueprint | null = bundledBlueprint,
): PlutusScript {
  return useValidator(INDEX_VALIDATOR, [], blueprint);
}

/** The policy id every entry is minted under, identical for every deployment. */
export function indexPolicy(blueprint: Blueprint | null = bundledBlueprint): string {
  return resolveScriptHash(indexScript(blueprint).code, "V3");
}

/** The one address every entry lives at. */
export function indexAddress(blueprint: Blueprint | null = bundledBlueprint): string {
  return serializePlutusScript(indexScript(blueprint), undefined, NETWORK_ID).address;
}

/** The full unit (policy + asset name) of one entry. */
export function indexUnit(
  name: string,
  blueprint: Blueprint | null = bundledBlueprint,
): string {
  return indexPolicy(blueprint) + name;
}

/** A datum node's byte-string payload, or null when it is not one. */
function bytesOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null) {
    const bytes = Object.hasOwn(value, "bytes")
      ? (value as { bytes?: unknown }).bytes
      : undefined;
    if (typeof bytes === "string" && /^[0-9a-f]*$/i.test(bytes)) {
      return bytes.toLowerCase();
    }
  }
  return null;
}

/**
 * Decode an inline `IndexDatum`: `Constr 0 [id, treasury, proposal_policy,
 * vote, settings, config]`. Throws on any other shape - a five-field datum is
 * the pre-`config` entry, and the caller skips it rather than trusting it.
 */
export function decodeIndexDatum(plutusData: string): IndexDatum {
  const decoded = deserializeDatum<Record<string, unknown>>(plutusData);
  const constructor = Number(
    Object.hasOwn(decoded, "constructor")
      ? decoded.constructor
      : decoded.alternative,
  );
  const fields = Array.isArray(decoded.fields) ? decoded.fields : [];
  if (constructor !== 0 || fields.length !== 6) {
    throw new Error(
      `not an IndexDatum: Constr ${constructor} with ${fields.length} field(s), want Constr 0 with 6`,
    );
  }
  const [id, treasury, proposalPolicy, vote, settings, config] =
    fields.map(bytesOf);
  if (
    id === null ||
    treasury === null ||
    proposalPolicy === null ||
    vote === null ||
    settings === null ||
    config === null
  ) {
    throw new Error("IndexDatum has a field that is not a byte string");
  }
  return {
    id: Buffer.from(id, "hex").toString("utf8"),
    treasury,
    proposalPolicy,
    vote,
    settings,
    config,
  };
}

/** One UTxO at the index address, decoded as far as it goes. */
export interface DirectoryEntry {
  /** The entry's asset name - the DAO's id, and its `/dao/<name>` URL segment. */
  name: string;
  /** Policy + name. */
  unit: string;
  /** The entry UTxO itself. */
  utxo: UTxO;
  /** The decoded datum, or null when it does not decode (a stale entry). */
  datum: IndexDatum | null;
  /** Why the datum did not decode, when it did not. */
  problem?: string;
}

/**
 * Every entry at the index address, in **one** query. This is the only request
 * discovery costs, on a devnet or on preprod.
 */
export async function entriesAtIndex(
  provider: ChainProvider,
  blueprint: Blueprint | null = bundledBlueprint,
): Promise<DirectoryEntry[]> {
  const policy = indexPolicy(blueprint);
  const utxos = await provider.fetchAddressUTxOs(indexAddress(blueprint));
  const entries: DirectoryEntry[] = [];
  for (const utxo of utxos) {
    const unit = utxo.output.amount
      .map((asset) => asset.unit)
      .find((candidate) => candidate.startsWith(policy));
    if (unit === undefined) continue;
    const name = unit.slice(policy.length);
    const datum = utxo.output.plutusData;
    if (datum === undefined || datum === "") {
      entries.push({ name, unit, utxo, datum: null, problem: "no inline datum" });
      continue;
    }
    try {
      entries.push({ name, unit, utxo, datum: decodeIndexDatum(datum) });
    } catch (err) {
      entries.push({ name, unit, utxo, datum: null, problem: describeError(err) });
    }
  }
  return entries;
}

/**
 * Where a treasury actually sits, from the entry's `treasury` hash: that hash
 * is the treasury NFT's **policy**, and the NFT's name is `"treasury"`, so the
 * asset route answers with the one address holding it. Best-effort: a chain
 * where the index has not caught up returns null rather than failing a read
 * that was only ever for display.
 */
export async function treasuryAddressOf(
  provider: ChainProvider,
  treasuryHash: string,
): Promise<string | null> {
  try {
    const res = await fetch(
      `${storeUrlOf(provider)}assets/${treasuryHash}${TREASURY_TOKEN_NAME}/addresses`,
    );
    if (!res.ok) return null;
    const list: unknown = await res.json();
    if (!Array.isArray(list) || list.length === 0) return null;
    const first = list[0] as Record<string, unknown>;
    return typeof first.address === "string" ? first.address : null;
  } catch {
    return null;
  }
}
