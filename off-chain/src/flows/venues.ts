/**
 * The DeFi venues a treasury can be pointed at, per network.
 *
 * A treasury only ever pays the addresses its **recipient allow-list** names,
 * and it may only hold and pay the units in its **asset allow-list**. So a
 * venue has to be in the first before the treasury can supply liquidity to it,
 * and the pool's assets have to be in the second before it can be paid: a
 * liquidity deposit pays the pair's second asset, an exit pays the LP token
 * back. This module is where those facts live per venue, so a deployment names
 * a venue instead of an address someone typed.
 *
 * The devnet venue is deliberately not here. It is SundaeSwap's published
 * source, deployed by `scripts/venue/sundae.ts`, and its order address is a
 * function of the settings UTxO that run mints - so it is read from the
 * deployment record, not from a constant.
 *
 * Preprod is **Minswap V2**, the only venue in `docs/reports/cardano-defi.md`
 * with a documented preprod deployment (reference-script UTxOs and published
 * hashes) *and* an order datum that supports a script owner/canceller plus a
 * datum-bearing success receiver, which is what the treasury's adapter needs.
 * Its order hash is derived from the script the venue itself publishes as the
 * `orderRef` reference UTxO in
 * `deployed/preprod/references.json` (Plutus V2, 2659 bytes); `verifyVenue`
 * re-derives it from the chain so the constant cannot drift unnoticed.
 */

import { resolveScriptHash, type IFetcher, type UTxO } from "@meshsdk/core";

import {
  scriptRefCode
} from "./chain-recover.js";

/** One venue on one network, as the deployment config needs it. */
export interface VenueProfile {
  /** How a deployment names it: `--venue <id>`. */
  readonly id: string;
  readonly network: "preprod";
  /**
   * The venue's order script. Orders - a supply or an exit - are paid to the
   * enterprise address of this hash, and it is the only address the treasury
   * may pay once the venue is in its allow-list.
   */
  readonly orderScriptHash: string;
  /** The venue's own reference UTxO carrying that script, for re-checking. */
  readonly orderReference: { readonly txHash: string; readonly index: number };
  /** Where these values come from, so they can be re-checked. */
  readonly source: string;
  /** What the treasury must be allowed to hold to use the venue. */
  readonly note: string;
}

export const MINISWAP_V2_PREPROD: VenueProfile = {
  id: "minswap-v2",
  network: "preprod",
  orderScriptHash: "da9525463841173ad1230b1d5a1b5d0a3116bbdeb4412327148a1b7a",
  orderReference: {
    txHash: "8c98f0530cba144d264fbd2731488af25257d7ce6a0cd1586fc7209363724f03",
    index: 0,
  },
  source:
    "https://github.com/minswap/minswap-dex-v2/blob/main/deployed/preprod/references.json (`orderRef`)",
  note:
    "a supply pays ADA plus the pool's second asset; an exit pays the pool's LP " +
    "token back, so both units belong in the asset allow-list",
};

/**
 * Every venue the repo knows, in the order a deployment that names none picks
 * from: the first is the default profile the deployment service's `kind:
 * "venue"` poll adopts.
 */
export const VENUES: readonly VenueProfile[] = [MINISWAP_V2_PREPROD];

/**
 * The venue a *client* named: an id we know, or the repo's default.
 *
 * A UI label ("SundaeSwap") names the worked example rather than a profile id,
 * so an unknown name is the default profile - the one a poll that named no venue
 * adopts - rather than a refusal.
 */
export function venueProfileOf(name: unknown): VenueProfile {
  const wanted = typeof name === "string" ? name.trim().toLowerCase() : "";
  const named = VENUES.find((venue) => venue.id.toLowerCase() === wanted);
  return named ?? VENUES[0]!;
}

/** The venue a deployment named, refused when it is not one we know. */
export function venueProfile(id: string): VenueProfile {
  const found = VENUES.find((venue) => venue.id === id);
  if (found === undefined) {
    throw new Error(
      `unknown venue "${id}" - known venues: ${VENUES.map((v) => v.id).join(", ")}`,
    );
  }
  return found;
}


/** What the chain says about a venue's order script. */
export interface VenueCheck {
  /** The hash re-derived from the reference UTxO the venue publishes. */
  readonly derived: string;
  /** Whether it matches the profile's constant. */
  readonly matches: boolean;
  /** The reference UTxO, as it is on the chain right now. */
  readonly utxo: UTxO;
}

/**
 * Re-derive a venue's order hash from the chain and compare it with the
 * profile. Read-only: it fetches the venue's own reference UTxO and hashes the
 * script inside it, which is the same script the ledger would run for an order.
 */
/**
 * A script's bytes as CBOR: the definite-length bytestring that wraps the
 * flat-encoded program.
 *
 * This matters because a script hash is `blake2b_224(version || cbor)`, not
 * `blake2b_224(version || flat)` - the ledger hashes the *serialised* script.
 * Hashing the flat bytes names a script that does not exist: for Minswap's
 * order script it produced `324e1dfe…`, which no node has, while the chain's
 * own answer for the same reference UTxO is `da952546…`. A treasury whose
 * allow-list carried the former would send funds to an address nothing can
 * ever spend.
 */
function cborBytes(hex: string): string {
  const n = hex.length / 2;
  if (n < 24) return (0x40 + n).toString(16).padStart(2, "0") + hex;
  if (n < 256) return "58" + n.toString(16).padStart(2, "0") + hex;
  if (n < 65536) return "59" + n.toString(16).padStart(4, "0") + hex;
  return "5a" + n.toString(16).padStart(8, "0") + hex;
}

export async function verifyVenue(
  fetcher: IFetcher,
  profile: VenueProfile,
): Promise<VenueCheck> {
  const [utxo] = await fetcher.fetchUTxOs(
    profile.orderReference.txHash,
    profile.orderReference.index,
  );
  if (utxo === undefined) {
    throw new Error(
      `the venue's reference UTxO ${profile.orderReference.txHash}#${profile.orderReference.index} ` +
        `is not on this chain (or this provider cannot see it)`,
    );
  }
  const ref = utxo.output.scriptRef;
  if (ref === undefined) {
    throw new Error(
      `the venue's reference UTxO ${profile.orderReference.txHash}#${profile.orderReference.index} ` +
        `carries no reference script`,
    );
  }
  const { code, version } = scriptRefCode(ref);
  const derived = resolveScriptHash(cborBytes(code), version);
  return { derived, matches: derived === profile.orderScriptHash, utxo };
}
