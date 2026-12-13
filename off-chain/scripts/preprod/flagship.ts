/**
 * The flagship treasury's configuration, exactly as `scripts/demo/boot.ts`
 * deployed it - shared by the preprod flows that **adopt** it.
 *
 * These are *constants*, not choices: `adoptTreasury` rebuilds every bound from
 * them and compares the hashes against the wallet datum the chain holds, so a
 * drift here does not silently prove a different bound - it returns null and the
 * flow stops, saying the deployment could not be reproduced.
 *
 * `preprod-guardrails` (the wallet's spend bounds) and `preprod-delegate` (the
 * treasury's stake credential) adopt the same flagship, so they read it from
 * here rather than each keeping a copy that can drift away from the other.
 *
 * See docs/preprod.md and .agents/standards.md.
 */

import { feeCapScript } from "@contracts-library/meshjs";
import { stringToHex } from "@meshsdk/core";

import {
  type Bound,
  type BoundContext,
  type DaoConfig
} from "../../src/flows/deploy.js";

export const ADA = 1_000_000n;

/** The M-of-N floor the flagship's operator config carries. */
export const FLAGSHIP_THRESHOLD = 3;

/** The ADA epoch cap: what one period may move out of the wallet. */
export const ADA_CAP = 100n * ADA;
/** The demo token's per-epoch cap. */
export const TOKEN_CAP = 1_000;
/** The community's governed service-fee rate, in basis points. */
export const FEE_BPS = 200;
/** The timelock the fee terms declare, in seconds. */
export const APPLY_DELAY_SECS = 3_600;
/** The cap the flagship carries on the transaction fee. */
export const TX_FEE_CAP = 5_000_000n;
/** The demo token's asset name, minted under the always-true fixture policy. */
export const TOKEN_NAME = stringToHex("demo");

/** The label the transaction-fee cap is published (and attributed) under. */
export const TX_FEE_CAP_TAG = "transaction-fee cap";

/**
 * The bound the flagship carries beyond what `boundsFor` builds: a cap on the
 * transaction fee. Shared by the deployment and by the flows' adoption probe,
 * which has to build exactly the same bound to recognise a treasury that is
 * already on chain.
 */
export function flagshipExtraBounds({ wallet, walletTokenName }: BoundContext): Bound[] {
  return [
    {
      tag: TX_FEE_CAP_TAG,
      script: feeCapScript({ wallet, walletTokenName, maxFee: Number(TX_FEE_CAP) }),
      next: () => 0,
    },
  ];
}

/**
 * The flagship's deployment configuration: 3-of-5 operators, a 100 ADA and
 * 1 000 demo-token epoch cap, a 200 bps service fee, and an hour's apply delay.
 *
 * The caller supplies what only its run knows - the committee's key hashes, the
 * addresses the recipient allow-list must admit, and the demo token's unit -
 * and nothing else, so both adopting flows describe the same deployment.
 */
export function flagshipConfig(p: {
  /** The 3-of-5 committee's key hashes, in the deployment's order. */
  operators: string[];
  /** The addresses the recipient allow-list admits. */
  recipients: string[];
  /** The demo token's unit (`policyId + name`), for the asset allow-list. */
  tokenUnit: string;
  /** The key the governed service fee is paid to. */
  feeBeneficiary: string;
}): DaoConfig {
  return {
    threshold: FLAGSHIP_THRESHOLD,
    operators: p.operators,
    recipients: p.recipients,
    adaCap: Number(ADA_CAP),
    assets: [{ unit: p.tokenUnit, cap: TOKEN_CAP }],
    feeBps: FEE_BPS,
    feeBeneficiary: p.feeBeneficiary,
    applyDelaySecs: APPLY_DELAY_SECS,
  };
}
