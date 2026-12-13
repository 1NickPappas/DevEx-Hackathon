/**
 * What every venue stage shares: the venue's own compiled code, the addresses
 * and out-refs its scripts are named by, and the deployment record the stages
 * hand each other.
 *
 * The venue is SundaeSwap's published source (`scripts/venue/fetch-venue.sh`
 * pins the revision and builds it into the gitignored `off-chain/.venue/`), so
 * the venue stage needs the blueprint **that build** produced rather than ours.
 * The Node driver reads it off disk and hands it in as a `VenueBlueprint`; a
 * browser driver passes the bundle it fetched. Nothing here touches the
 * filesystem, so this module is browser-safe like the rest of `src/flows/`.
 */

import {
  applyParamsToScript,
  type PlutusScript,
  serializePlutusScript,
  type Data,
} from "@meshsdk/core";
import { blake2b } from "@meshsdk/core-cst";
import { outputRefToData } from "@contracts-library/meshjs";

import { NETWORK_ID } from "../chain.js";
import type { Report } from "../checks.js";

/** The venue's own CIP-57 blueprint, as data: what its `aiken build` produced. */
export interface VenueBlueprint {
  validators: { title: string; compiledCode: string }[];
}

/**
 * One of the venue's compiled validators, from its own blueprint.
 *
 * CIP-57's `compiledCode` is already CBOR-encoded, which is what MeshJS's
 * `applyParamsToScript` wants. A suffix matches either the whole title or its
 * last dotted segment, because the venue's own titles are `module.validator`.
 */
export function validatorOf(venue: VenueBlueprint, suffix: string): string {
  const found = venue.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (found === undefined) {
    throw new Error(
      `validator "${suffix}" is not in the venue's blueprint (have: ${venue.validators
        .map((v) => v.title)
        .join(", ")})`,
    );
  }
  return found.compiledCode;
}

/** One of the venue's scripts, parameterised the way its own ABI expects. */
function venueScript(venue: VenueBlueprint, suffix: string, params: Data[]): string {
  return applyParamsToScript(validatorOf(venue, suffix), params, "Mesh");
}

/** The parameterised Plutus V3 script MeshJS expects. */
export function script(code: string): PlutusScript {
  return { code, version: "V3" };
}

/**
 * A script's address, as the venue's own scripts are addressed.
 *
 * `serializePlutusScript` defaults `isScriptStakeCredential` to false, i.e. a
 * *key* stake credential. The venue's addresses that carry a stake half use its
 * own `pool_stake` script, and its settings list that hash under
 * `authorized_staking_keys` as a `Script` credential - so the address has to be
 * built with the script flag, or the pool's own mint refuses the address it was
 * published at (`expect ... == Some(Inline(a))`).
 */
export function addressOf(code: string, stakeHash?: string, isScriptStake = false): string {
  return serializePlutusScript(script(code), stakeHash, NETWORK_ID, isScriptStake).address;
}

/** One out-ref, as the ledger and the record both spell it. */
export interface OutRef {
  txHash: string;
  outputIndex: number;
}

/** `txHash#outputIndex`, the key the ledger names an input by. */
export const refKey = (ref: OutRef): string =>
  `${ref.txHash.toLowerCase()}#${ref.outputIndex}`;

/**
 * The ledger's canonical input order: transaction id first, then index. A
 * string comparison of `hash#index` is *not* the same order once indices differ
 * in digit count (`#10` sorts before `#2`), so both parts are compared here.
 */
export function sortsBefore(a: OutRef, b: OutRef): boolean {
  return a.txHash === b.txHash ? a.outputIndex < b.outputIndex : a.txHash < b.txHash;
}

// --------------------------------------------- the venue's script parameters

/** `settings.settings.mint`, one-shot against the boot UTxO's out-ref. */
export function settingsScriptFor(venue: VenueBlueprint, bootUtxo: OutRef): string {
  return venueScript(venue, "settings.settings.mint", [outputRefToData(bootUtxo)]);
}

/** `pool.manage.else`, bound to one settings instance for good. */
export function manageScriptFor(venue: VenueBlueprint, settingsPolicy: string): string {
  return venueScript(venue, "pool.manage.else", [settingsPolicy]);
}

/** `pool.pool.mint`, bound to the manage script and the settings policy. */
export function poolScriptFor(
  venue: VenueBlueprint,
  manageHash: string,
  settingsPolicy: string,
): string {
  return venueScript(venue, "pool.pool.mint", [manageHash, settingsPolicy]);
}

/** `pool_stake.pool_stake.else`, the credential a pool's output must carry. */
export function poolStakeScriptFor(venue: VenueBlueprint, settingsPolicy: string): string {
  return venueScript(venue, "pool_stake.pool_stake.else", [settingsPolicy, 0]);
}

/** `order.order.spend`, bound to the pool's stake credential. */
export function orderScriptFor(venue: VenueBlueprint, poolStakeHash: string): string {
  return venueScript(venue, "order.order.spend", [poolStakeHash]);
}

/**
 * The pool's identifier: `blake2b_256(txId ∥ '#' ∥ index)[4:]`, the venue's own
 * derivation (`validators/pool.ak:363-391`). `int_to_ident` requires the index
 * to fit one byte, which every output index does, and `blake2b.hash(data, 32)`
 * returns the 32-byte digest as 64 hex characters - so dropping the first four
 * *bytes* is dropping the first eight characters.
 */
export function poolIdentifier(seed: OutRef): string {
  if (seed.outputIndex > 255) {
    throw new Error(`output index ${seed.outputIndex} does not fit one byte`);
  }
  const bytes = new Uint8Array(seed.txHash.length / 2 + 2);
  for (let i = 0; i < seed.txHash.length / 2; i += 1) {
    bytes[i] = Number.parseInt(seed.txHash.slice(i * 2, i * 2 + 2), 16);
  }
  bytes[bytes.length - 2] = 0x23;
  bytes[bytes.length - 1] = seed.outputIndex;
  return blake2b.hash(bytes, 32).slice(8);
}

/** The largest integer whose square is at most `n` - the venue's initial LP. */
export function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

// ------------------------------------------------- the deployment record

/**
 * What the venue stages publish and read: the gitignored
 * `off-chain/.venue/deployment.json`, as data.
 *
 * The driver owns the file (a script writes it with Node's `fs`); the flows
 * only ever see this object, change the pieces they own and hand the whole
 * thing back. Every stage therefore works from *the record the chain agrees
 * with* - a fold moves the pool's out-ref, a scoop leaves a position, a redeem
 * leaves the LP home - and the returned object is what the driver writes.
 */
export interface VenueDeployment {
  /** The venue source revision the scripts were built from. */
  revision?: string;
  bootUtxo?: OutRef;
  bootAccount?: { address: string };
  settings?: {
    policy?: string;
    address?: string;
    tx?: string;
    utxo?: OutRef;
    /** Where `pool_stake` pays the venue's treasury on every withdrawal. */
    treasuryAddress?: string;
    /** The key `pool_stake` requires as a signer on every withdrawal. */
    treasuryAdminKeyHash?: string;
    datum?: unknown;
  };
  pool?: {
    hash?: string;
    address?: string;
    ref?: OutRef;
    utxo?: OutRef;
    identifier?: string;
    quantityA?: string;
    quantityB?: string;
    protocolFees?: string;
    circulatingLp?: string;
    nftName?: string;
    lpName?: string;
    refName?: string;
  };
  poolStake?: { hash?: string };
  venueDelegate?: { hash?: string };
  order?: { hash?: string; address?: string };
  manage?: { hash?: string };
  adapter?: { hash?: string; address?: string };
  registry?: {
    policy?: string;
    address?: string;
    /** The registry's launch UTxO, recorded whole by the deployment. */
    utxo?: unknown;
    script?: { code: string; version: string };
    applyDelayMs?: number;
    modules?: number;
    moduleMap?: Record<string, string>;
    delegateRegisteredAt?: string;
  };
  treasury?: {
    walletAddress?: string;
    walletHash?: string;
    registryPolicy?: string;
    configUtxo?: unknown;
    daoConfig?: unknown;
    walletUtxo?: { input: OutRef };
    walletRef?: { input: OutRef };
    walletScript?: { code: string; version: string };
    spenders?: { tag: string; scriptHash: string; ref: OutRef }[];
    initialDatum?: unknown;
    settingsUtxo?: OutRef;
    interval?: number;
  };
  testAsset?: { policy?: string; name?: string; unit?: string };
  onChain?: unknown;
  position?: {
    utxo?: OutRef | null;
    lp?: string;
    poolIdentifier?: string;
    poolHash?: string;
    lpName?: string;
    venue?: string;
    openedAt?: number;
  };
  withdrawalOrder?: {
    tx?: string;
    utxo?: OutRef;
    amount?: string;
    lpUnit?: string;
    destination?: string;
    venue?: string;
    at?: string;
  };
  withdrawal?: unknown;
  redeem?: { tx?: string; spent?: string; at?: string };
  custody?: { refusals?: unknown[] };
}

/** `JSON.stringify` with bigints spelled out, as the record's integers arrive. */
export function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

/**
 * What a venue stage hands its driver: the report a human reads, the record
 * with the stage's changes applied, and every transaction it submitted.
 */
export interface VenueStageResult {
  report: Report;
  deployment: VenueDeployment;
  /** The transactions this stage submitted, in submission order. */
  txIds: string[];
}
