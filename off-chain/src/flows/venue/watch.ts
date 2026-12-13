/**
 * Watching a venue order settle - the half of the flow that is **not** ours.
 *
 * On a devnet the treasury's order is folded by our own scooper (`venueScoop`),
 * inside the same flow, so there is nothing to wait for. Against a **public**
 * venue the settlement belongs to a *listed* scooper: the order is an ordinary
 * UTxO at the venue's order script, and the venue's rules let a scooper spend it
 * when they choose. The order is neither caused nor timed by the treasury, so
 * the honest thing a flow can do is watch the chain - the order's out-ref until
 * it goes, and the adapter for the LP the venue issues - and report what it saw.
 *
 * Nothing here submits: a watcher that could make the settlement happen would be
 * our scooper, which is exactly what a public venue does not run.
 */

import type { UTxO } from "@meshsdk/core";

import type { ChainProvider } from "../chain.js";
import { refKey, type OutRef } from "./common.js";

/** What a watch saw: the order's fate, and the position if one landed. */
export interface VenueSettlement {
  /** True once the order's out-ref is no longer among the order script's UTxOs. */
  consumed: boolean;
  /** The LP the venue issued at the adapter, if it is there now. */
  position?: UTxO;
}

const sleep = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

/**
 * Watch the order until a scooper settles it, or until `timeoutMs` passes.
 *
 * A position is found by the LP's **policy**, not by an out-ref: the pool that
 * mints it is the one the order names, and the adapter is where the order's
 * destination sends it. So "the LP is at the adapter" is the venue's own
 * statement that the order executed, and the caller can act on it.
 */
export async function watchVenueSettlement(p: {
  provider: ChainProvider;
  /** The order this watch follows: the out-ref the deposit left behind. */
  order: OutRef;
  /** The venue's order script, where the order sits until a scooper takes it. */
  orderAddress: string;
  /** The treasury's custody address: where the LP is paid. */
  adapterAddress: string;
  /** The pool whose LP marks the position (its policy is the LP's). */
  poolHash: string;
  /** How long to watch, in ms. */
  timeoutMs: number;
  log?: (line: string) => void;
}): Promise<VenueSettlement> {
  const deadline = Date.now() + p.timeoutMs;
  let consumed = false;
  for (;;) {
    const position = (await p.provider.fetchAddressUTxOs(p.adapterAddress)).find((utxo) =>
      utxo.output.amount.some(
        (asset) => asset.unit.length > 56 && asset.unit.slice(0, 56) === p.poolHash,
      ),
    );
    if (position !== undefined) return { consumed: true, position };

    const atOrder = await p.provider.fetchAddressUTxOs(p.orderAddress);
    consumed = !atOrder.some((utxo) => refKey(utxo.input) === refKey(p.order));

    const remaining = deadline - Date.now();
    if (remaining <= 0) return { consumed };
    p.log?.(
      `the order ${refKey(p.order)} is ${consumed ? "gone" : "still at the order script"}` +
        `, and no LP of pool ${p.poolHash.slice(0, 12)}... is at the adapter yet` +
        " - the settlement belongs to the venue's scoopers",
    );
    await sleep(Math.min(5_000, remaining));
  }
}
