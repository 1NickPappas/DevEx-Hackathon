import type { UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  type YaciProvider
} from "../../scripts/lib/devnet.js";
import {
  confirmedUtxo,
  PhantomUtxo,
  type TxFetchPolicy,
  utxoOf
} from "../../src/flows/chain.js";

/**
 * The address route can report a UTxO the chain has never had: on preprod the
 * flagship wallet's address answered with one whose transaction hash 404s, and
 * MeshJS's provider retries that fetch **without bound** - so the reader that
 * picked it issued one request per block for eight minutes without returning.
 *
 * These tests pin the two things that stop it: the transaction-route fetch is
 * bounded (a hash the route never answers for fails, naming the out-ref, instead
 * of looping), and a reader that picked a phantom takes the next UTxO the
 * address route offers.
 */

/** The parts of a UTxO these readers touch. */
const utxo = (txHash: string, outputIndex: number): UTxO =>
  ({
    input: { txHash, outputIndex },
    output: {
      address: "addr_test1wreader",
      amount: [{ unit: "lovelace", quantity: "10000000" }],
    },
  }) as UTxO;

const ADDRESS = "addr_test1wreader";

/** A provider whose transaction route answers for `known` and never for `hang`. */
const provider = (opts: {
  address?: UTxO[];
  known?: Record<string, UTxO[]>;
  hang?: string[];
}): YaciProvider =>
  ({
    fetchAddressUTxOs: async () => opts.address ?? [],
    fetchUTxOs: async (txHash: string) => {
      if (opts.hang?.includes(txHash)) {
        // What MeshJS's provider does with a hash the route 404s: retry forever.
        return new Promise<never>(() => {});
      }
      const outs = opts.known?.[txHash];
      if (outs === undefined) throw new Error(`the route has no transaction ${txHash}`);
      return outs;
    },
  }) as unknown as YaciProvider;

/** Two attempts of 20 ms: the bound, without the preprod-sized waits. */
const fast: TxFetchPolicy = { attempts: 2, timeoutMs: 20 };

describe("the transaction-route readers", () => {
  it("returns the real UTxO when the address route offers a phantom first", async () => {
    const phantom = utxo("ph4nt0m", 0);
    const real = utxo("rea1", 0);
    const p = provider({ address: [phantom, real], hang: ["ph4nt0m"], known: { rea1: [real] } });
    const logged: string[] = [];

    const picked = await confirmedUtxo(p, ADDRESS, await p.fetchAddressUTxOs(ADDRESS), {
      policy: fast,
      log: (message) => logged.push(message),
    });

    expect(picked?.input.txHash).toBe("rea1");
    expect(logged.join("\n")).toContain("ph4nt0m#0");
  });

  it("throws a named error when every UTxO the address route offers is a phantom", async () => {
    const phantom = utxo("ph4nt0m", 0);
    const p = provider({ address: [phantom], hang: ["ph4nt0m"] });

    await expect(confirmedUtxo(p, ADDRESS, [phantom], { policy: fast })).rejects.toThrow(
      /does not know ph4nt0m#0/,
    );
  });

  it("bounds the fetch instead of looping on a hash the route never answers for", async () => {
    const p = provider({ hang: ["ph4nt0m"] });

    const read = utxoOf(p, { txHash: "ph4nt0m", outputIndex: 0 }, fast);

    await expect(read).rejects.toThrow(PhantomUtxo);
    await expect(read).rejects.toThrow(/does not know ph4nt0m#0/);
  });

  it("treats an output the transaction does not have as a phantom too", async () => {
    const real = utxo("rea1", 0);
    const p = provider({ known: { rea1: [real] } });

    await expect(utxoOf(p, { txHash: "rea1", outputIndex: 3 }, fast)).rejects.toThrow(
      /no output rea1#3/,
    );
  });

  it("returns nothing when the address route reports nothing at all", async () => {
    const p = provider({});

    expect(await confirmedUtxo(p, ADDRESS, [])).toBeUndefined();
  });
});
