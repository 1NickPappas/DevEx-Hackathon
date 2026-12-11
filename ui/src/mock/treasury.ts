/**
 * The mock treasury. Hand-written: nothing here is read from a chain, and the
 * UI says so. The numbers are chosen to make the bounds legible — a spend that
 * fits, a spend that does not, and an epoch that is already partly spent.
 *
 * The shapes mirror the real deployment (see on-chain/lib/treasury/*.ak and
 * openspec/changes/bounded-liquidity-dao/specs/), so when the flows are wired
 * in later the data model does not have to move.
 */

export type AssetAmount = { asset: string; amount: number };

export type Recipient = {
  label: string;
  kind: "script" | "treasury";
  credential: string;
  note: string;
};

export const treasury = {
  label: "Project X treasury",
  address: "addr_test1wq8f7x3k…m4t9",
  walletScriptHash: "63e9b4f64d1f596aae81006f8c05441c124d91dc7bc097fa7d8ee493",
  /** The stake validator being written now; the shipped mint still uses an enterprise address. */
  stakeScriptHash: "482f01bc2d66efa945fc43f0fb7df02fc18e7798cb81fa25472f85fd",

  balance: [
    { asset: "ADA", amount: 1_000_000 },
    { asset: "USDCx", amount: 100_000 },
    { asset: "SNEK", amount: 250_000 },
  ] as AssetAmount[],

  operators: { threshold: 3, total: 5, label: "the liquidity committee" },

  bounds: {
    recipients: [
      {
        label: "SundaeSwap pool v3",
        kind: "script",
        credential: "a41a6c5795082b3618166444e838b7063c1f7fe2ec4d8594061ab77e",
        note: "approved DEX venue",
      },
      {
        label: "FluidTokens lending",
        kind: "script",
        credential: "167be2d9a7c41b0e5f8d2a6c9b3e7f1d4a8c2e6b9f3d7a1c5e8b2f6d9a3c7e1b",
        note: "approved lending venue",
      },
      {
        label: "the treasury itself",
        kind: "treasury",
        credential: "63e9b4f64d1f596aae81006f8c05441c124d91dc7bc097fa7d8ee493",
        note: "a change output is always allowed",
      },
    ] as Recipient[],
    assets: ["ADA", "USDCx", "SNEK"],
    adaEpochCap: 50_000,
    assetEpochCaps: { USDCx: 5_000, SNEK: 20_000 } as Record<string, number>,
    /** Published as a reference script at deployment; raising it means registering a new one. */
    publishedAsReferenceScript: true,
  },

  epoch: {
    number: 512,
    spentAda: 12_400,
    spentByAsset: { USDCx: 1_200, SNEK: 4_000 } as Record<string, number>,
  },

  feeTerms: {
    rateBps: 200,
    rateLabel: "2% of what actually moves",
    beneficiary: {
      label: "the service provider",
      credential: "d91c4f8a2b6e0d3a7c5f1b9e4d8a2c6f0b3e7d1a5c9f2b6e0d4a8c1f7b3e5d9a",
    },
  },

  settings: {
    /** The deployment floor. A proposal may not install anything shorter. */
    minApplyDelayMs: 60_000,
    applyDelayLabel: "60 s",
    queued: {
      what: "fee rate 200 → 350 bps",
      proposedAt: "epoch 512, slot 1833",
      appliesAt: "one delay from now",
    },
  },

  registry: {
    adapter: "the liquidity adapter",
    delegate: "SundaeSwap pool v3 (order script)",
    delegateHash: "a41a6c5795082b3618166444e838b7063c1f7fe2ec4d8594061ab77e",
    version: 1,
  },

  stake: {
    /** Honest state: the credential is specified, the shipped mint is not yet a base address. */
    status: "specified" as "specified" | "delegated",
    pool: "pool1wvqhvyrgwch4jq9aa84hc8q4kzvyq2z3xr6mpafkqmx9wce39zy",
    poolLabel: "the devnet block producer",
    note: "the validator is being written; the shipped mint still uses an enterprise address, so nothing is delegated yet",
  },
};

export type Treasury = typeof treasury;

/** Epoch spend as a percentage of the ADA cap, for the header bar. */
export function adaEpochUsage(t: Treasury = treasury): number {
  return Math.min(100, Math.round((t.epoch.spentAda / t.bounds.adaEpochCap) * 100));
}

export function assetEpochUsage(asset: string, t: Treasury = treasury): number {
  const cap = t.bounds.assetEpochCaps[asset];
  if (!cap) return 0;
  return Math.min(100, Math.round(((t.epoch.spentByAsset[asset] ?? 0) / cap) * 100));
}

export function findRecipient(credential: string, t: Treasury = treasury) {
  return t.bounds.recipients.find((r) => r.credential === credential);
}

export const fmt = (n: number) => n.toLocaleString("en-US");
