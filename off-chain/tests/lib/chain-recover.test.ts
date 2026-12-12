import { deserializeDatum, mConStr0, resolveDataHash, serializeData } from "@meshsdk/core";
import { settingsDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { toMeshData } from "../../scripts/lib/chain-recover.js";

/**
 * `toMeshData` exists because MeshJS has two `Data` schemas and only one of them
 * builds transactions. A value read off the chain comes back in the decoder's
 * schema (`{constructor, fields}` with `{int}`/`{bytes}` leaves); the builder
 * wants its own (`{alternative, fields}`, bare integers, bare hex strings).
 *
 * Handing the decoder's schema to the builder does not fail where the mistake
 * is: the builder reads `alternative` off the node, finds `undefined`, and
 * `BigInt(undefined)` throws "Cannot convert undefined to a BigInt" from inside
 * MeshJS. It surfaced only on a real deployment, on the one step that writes a
 * chain-read datum back into a transaction (`Propose` carries the settings
 * `current` it must leave untouched), which is why it is pinned here.
 */

/** Our `TreasurySettings`: `Constr 0 [apply_delay, Constr 0 [beneficiary, rate]]`. */
const terms = mConStr0([
  3_600_000,
  mConStr0([mConStr0(["dce10429d965f18fff7c047c512195cdd12e392d2b8840ed406f3b43"]), 200]),
]);

/** A settings datum as the chain holds it, and as the decoder reads it back. */
const written = settingsDatumToData({ current: terms, next: null, nextApply: null });
const cbor = serializeData(written);
const decoded = deserializeDatum(cbor);

describe("toMeshData", () => {
  it("re-encodes a datum read off the chain to the bytes the chain holds", () => {
    // The property the fix rests on: `Propose`/`Apply` write `current` back, so
    // the trip through the builder has to be lossless, not merely accepted.
    expect(resolveDataHash(toMeshData(decoded))).toBe(resolveDataHash(written));
  });

  it("accepts what the decoder produces, which the builder would not", () => {
    expect(decoded).toMatchObject({ constructor: expect.anything() });

    expect(() => resolveDataHash(decoded as never)).toThrow(/BigInt/i);
    expect(() => resolveDataHash(toMeshData(decoded))).not.toThrow();
  });

  it("keeps every leaf of a nested datum", () => {
    expect(toMeshData(decoded)).toEqual({
      alternative: 0,
      fields: [
        {
          alternative: 0,
          fields: [
            3_600_000n,
            {
              alternative: 0,
              fields: [
                {
                  alternative: 0,
                  fields: ["dce10429d965f18fff7c047c512195cdd12e392d2b8840ed406f3b43"],
                },
                200n,
              ],
            },
          ],
        },
        { alternative: 1, fields: [] },
        { alternative: 1, fields: [] },
      ],
    });
  });

  it("refuses a value that is not a datum node, rather than encoding nonsense", () => {
    expect(() => toMeshData(null)).toThrow(/not a Plutus datum node/);
    expect(() => toMeshData({ nothing: "like this" })).toThrow(/not a Plutus datum node/);
  });
});
