/**
 * The mock DAO directory. One entry is the real deployment this repository
 * builds — "Project X", whose numbers come straight from `treasury.ts`. The
 * rest are clearly-labelled illustrative treasuries that show the same product
 * shape on other communities.
 *
 * Nothing here is read from a chain. The role model is the one the contracts
 * actually enforce — an operator M-of-N, a governed fee beneficiary, and a
 * token-holder DAO that may change the bounds — never an invented one.
 */

import { treasury, type AssetAmount, type Recipient } from "@/mock/treasury";

export type DaoKind = "real" | "illustrative";

/** The stages a proposal is legible in — the library's Draft/Voting/Tally plus its terminal states. */
export type ProposalStage =
  | "voting"
  | "tally"
  | "queued"
  | "executed"
  | "cancelled"
  | "defeated";

export type Proposal = {
  id: string;
  title: string;
  summary: string;
  author: string;
  stage: ProposalStage;
  /** Live stages carry the tally and the bar it has to clear. */
  tally?: { yes: number; no: number; abstain: number; unit: string };
  threshold?: number;
  deadline?: string;
  /** Terminal stages say when it resolved and what the effect did. */
  resolvedAt?: string;
  effect?: string;
};

export type DaoMember = { label: string; credential: string };

/**
 * A DeFi position the treasury holds: value the adapter put into an
 * allow-listed venue, and the venue's own claim on it. The treasury never holds
 * the venue's assets outright — it holds a position UTxO at the adapter,
 * labelled with the venue and the position asset (see the on-chain
 * `treasury/venue` module).
 */
export type Position = {
  /** The venue, in the deployment's own words. */
  venue: string;
  /** What the venue is, which is what the interactions below depend on. */
  kind: "Dex" | "Lending";
  /** The position asset: an LP token, or a lending receipt. */
  asset: { label: string; amount: number };
  /** When the treasury opened it. */
  openedAt: string;
  /** What the bounds let an operator do with it, and which bound decides. */
  interactions: { what: string; bound: string }[];
};

export type Dao = {
  id: string;
  kind: DaoKind;
  name: string;
  tagline: string;
  about: string;
  address: string;
  assets: AssetAmount[];
  epoch: { number: number; spentAda: number; spentByAsset: Record<string, number> };
  bounds: {
    adaEpochCap: number;
    assetEpochCaps: Record<string, number>;
    assets: string[];
    recipients: Recipient[];
  };
  operators: { threshold: number; total: number; label: string; members: DaoMember[] };
  feeTerms: { rateBps: number; rateLabel: string; beneficiary: DaoMember };
  settings: { applyDelayLabel: string; queued: { what: string; appliesAt: string } | null };
  stake: { status: "specified" | "delegated"; note: string };
  proposals: Proposal[];
  /**
   * The DeFi positions the treasury holds. Absent when it holds none — which
   * is the honest state of a treasury whose community has not yet listed a
   * venue, not a missing feature.
   */
  positions?: Position[];
};

export const proposalStageLabels: Record<ProposalStage, string> = {
  voting: "Voting",
  tally: "Tally",
  queued: "Passed — behind the timelock",
  executed: "Executed",
  cancelled: "Cancelled",
  defeated: "Defeated",
};

export const activeStages: ProposalStage[] = ["voting", "tally", "queued"];
export const isActive = (p: Proposal) => activeStages.includes(p.stage);

/** Epoch spend as a percentage of an asset's cap. */
export function epochUsage(dao: Dao, asset: string): number {
  if (asset === "ADA") {
    return Math.min(100, Math.round((dao.epoch.spentAda / dao.bounds.adaEpochCap) * 100));
  }
  const cap = dao.bounds.assetEpochCaps[asset];
  if (!cap) return 0;
  return Math.min(100, Math.round(((dao.epoch.spentByAsset[asset] ?? 0) / cap) * 100));
}

export const daos: Dao[] = [
  {
    id: "project-x",
    kind: "real",
    name: treasury.label,
    tagline: "The treasury this repository deploys and proves.",
    about:
      "The reference deployment: one smart_wallet UTxO holding ADA and native tokens, every spend bounded by delegated restriction scripts, and the bounds themselves governed by the token holders.",
    address: treasury.address,
    assets: treasury.balance,
    epoch: treasury.epoch,
    bounds: treasury.bounds,
    operators: {
      threshold: treasury.operators.threshold,
      total: treasury.operators.total,
      label: treasury.operators.label,
      members: [
        { label: "operator 1 — hardware key", credential: "4a7c…9f21" },
        { label: "operator 2 — multisig signer", credential: "b8e1…3d47" },
        { label: "operator 3 — cold key", credential: "1f95…c608" },
        { label: "operator 4 — the operator desk", credential: "e2d4…7a19" },
        { label: "operator 5 — backup signer", credential: "6c30…f8b2" },
      ],
    },
    feeTerms: {
      rateBps: treasury.feeTerms.rateBps,
      rateLabel: treasury.feeTerms.rateLabel,
      beneficiary: treasury.feeTerms.beneficiary,
    },
    settings: {
      applyDelayLabel: treasury.settings.applyDelayLabel,
      queued: treasury.settings.queued,
    },
    stake: { status: treasury.stake.status, note: treasury.stake.note },
    proposals: [
      {
        id: "px-raise-ada-cap",
        title: "Raise the ADA epoch cap to 75,000",
        summary:
          "Give the committee more room per epoch without removing the ceiling. A spending bound, so it takes effect by registering the new parameterised script and deregistering the old.",
        author: "the community",
        stage: "voting",
        tally: { yes: 412_000, no: 96_000, abstain: 12_000, unit: "GOV" },
        threshold: 300_000,
        deadline: "voting ends in 2 days (epoch 513)",
      },
      {
        id: "px-rotate-operator",
        title: "Rotate operator 4 off the committee",
        summary:
          "Replace one of the five signers. The operator config lives in the settings UTxO, so the change applies one delay after the poll passes.",
        author: "a token holder",
        stage: "tally",
        tally: { yes: 355_000, no: 141_000, abstain: 0, unit: "GOV" },
        threshold: 300_000,
        deadline: "tally ends in 6 h",
      },
      {
        id: "px-fee-rate",
        title: "Raise the service fee to 350 bps",
        summary:
          "The fee is still a share of what actually moves, still capped per asset, still paid only to the approved beneficiary — the rate itself goes up.",
        author: "the service provider",
        stage: "queued",
        resolvedAt: "epoch 512, slot 1833",
        effect:
          "The settings UTxO's next value is set to a 350 bps rate; it applies one apply delay from now, with no key needed to apply it.",
      },
      {
        id: "px-recipient-list",
        title: "Adopt the recipient allow-list",
        summary:
          "Name the venues the committee may pay, by payment credential.",
        author: "the community",
        stage: "executed",
        resolvedAt: "epoch 498",
        effect:
          "The wallet's allow-list spender is registered with the community's venue credentials, and the treasury's own change outputs stay allowed.",
      },
      {
        id: "px-fee-beneficiary",
        title: "Rotate the service provider",
        summary: "Point the governed fee at the current provider's credential.",
        author: "the community",
        stage: "executed",
        resolvedAt: "epoch 505",
        effect: "The settings UTxO's fee beneficiary is updated after the apply delay.",
      },
      {
        id: "px-zero-fee",
        title: "Set the service fee to zero",
        summary: "An author withdrew the poll before voting closed.",
        author: "a token holder",
        stage: "cancelled",
        resolvedAt: "epoch 501, cancelled by the author",
      },
      {
        id: "px-drop-recipient-list",
        title: "Remove the recipient allow-list",
        summary:
          "Would let a spend go anywhere. It closed without meeting its threshold, so no effect ran.",
        author: "an operator",
        stage: "defeated",
        resolvedAt: "epoch 496, closed without executing an effect",
      },
    ],
  },

  {
    id: "cardano-commons",
    kind: "illustrative",
    name: "Cardano Commons",
    tagline: "A community grant treasury for public-goods work.",
    about:
      "An illustrative treasury: the community votes grants through, and a small grants committee pays the approved recipients inside a per-epoch ceiling.",
    address: "addr_test1wq…commons",
    assets: [
      { asset: "ADA", amount: 250_000 },
      { asset: "USDCx", amount: 40_000 },
    ],
    epoch: { number: 512, spentAda: 8_000, spentByAsset: { USDCx: 0 } },
    bounds: {
      adaEpochCap: 25_000,
      assetEpochCaps: { USDCx: 10_000 },
      assets: ["ADA", "USDCx"],
      recipients: [
        {
          label: "the grants disburser",
          kind: "script",
          credential: "5b1e…a902",
          note: "the script that pays approved grantees",
        },
        {
          label: "the treasury itself",
          kind: "treasury",
          credential: "5b1e…a902",
          note: "a change output is always allowed",
        },
      ],
    },
    operators: {
      threshold: 2,
      total: 3,
      label: "the grants committee",
      members: [
        { label: "steward 1", credential: "90a4…1c77" },
        { label: "steward 2", credential: "3d18…b6e0" },
        { label: "steward 3", credential: "cf62…04a9" },
      ],
    },
    feeTerms: {
      rateBps: 100,
      rateLabel: "1% of what actually moves",
      beneficiary: { label: "the operations provider", credential: "aa10…77c3" },
    },
    settings: { applyDelayLabel: "24 h", queued: null },
    stake: {
      status: "specified",
      note: "the stake credential is specified; the illustrative deployment is not delegated yet",
    },
    positions: [
      {
        venue: "SundaeSwap V3 — ADA/USDCx pool",
        kind: "Dex",
        asset: { label: "LP tokens", amount: 12_400 },
        openedAt: "epoch 508",
        interactions: [
          {
            what: "deposit more liquidity into the same pool",
            bound: "the ADA and per-asset epoch caps, and the recipient allow-list",
          },
          {
            what: "withdraw the position back to the treasury",
            bound: "the recipient allow-list — the treasury itself is always allowed",
          },
          {
            what: "close the position and burn the LP tokens",
            bound: "the adapter's registered delegate, which decides where a position may go",
          },
        ],
      },
    ],
    proposals: [
      {
        id: "cc-cohort-4",
        title: "Fund cohort 4 — three grants",
        summary: "18,000 ADA across three public-goods teams, paid as they hit milestones.",
        author: "a steward",
        stage: "voting",
        tally: { yes: 61_000, no: 22_000, abstain: 4_000, unit: "GOV" },
        threshold: 50_000,
        deadline: "voting ends in 1 day",
      },
      {
        id: "cc-cap",
        title: "Raise the ADA epoch cap to 40,000",
        summary: "Give the committee headroom for a bigger cohort.",
        author: "the community",
        stage: "executed",
        resolvedAt: "epoch 509",
        effect:
          "A new parameterised cap script is registered and the old one deregistered, through the wallet's governed permission update.",
      },
      {
        id: "cc-open-list",
        title: "Pay an unvetted recipient",
        summary: "Would send 5,000 ADA to a script that is not on the allow-list.",
        author: "a steward",
        stage: "defeated",
        resolvedAt: "epoch 507, closed without executing an effect",
      },
    ],
  },

  {
    id: "open-source-collective",
    kind: "illustrative",
    name: "Open Source Collective",
    tagline: "Maintainer stipends and security audits.",
    about:
      "An illustrative treasury: token holders set the stipend ceiling, and a three-signer maintainer council pays maintainers and audit firms inside it.",
    address: "addr_test1wq…osc",
    assets: [
      { asset: "ADA", amount: 620_000 },
      { asset: "USDCx", amount: 180_000 },
      { asset: "SNEK", amount: 90_000 },
    ],
    epoch: { number: 512, spentAda: 22_000, spentByAsset: { USDCx: 3_000, SNEK: 0 } },
    bounds: {
      adaEpochCap: 60_000,
      assetEpochCaps: { USDCx: 20_000, SNEK: 15_000 },
      assets: ["ADA", "USDCx", "SNEK"],
      recipients: [
        {
          label: "the stipend stream",
          kind: "script",
          credential: "7c40…2ea1",
          note: "pays monthly stipends to maintainers",
        },
        {
          label: "the audit escrow",
          kind: "script",
          credential: "d9b3…540f",
          note: "holds funds until an audit is delivered",
        },
        {
          label: "the treasury itself",
          kind: "treasury",
          credential: "d9b3…540f",
          note: "a change output is always allowed",
        },
      ],
    },
    operators: {
      threshold: 2,
      total: 3,
      label: "the maintainer council",
      members: [
        { label: "maintainer A", credential: "1122…ab34" },
        { label: "maintainer B", credential: "5566…cd78" },
        { label: "maintainer C", credential: "9900…ef12" },
      ],
    },
    feeTerms: {
      rateBps: 50,
      rateLabel: "0.5% of what actually moves",
      beneficiary: { label: "the collective's ops arm", credential: "bb21…88d4" },
    },
    settings: {
      applyDelayLabel: "48 h",
      queued: { what: "fee rate 50 → 75 bps", appliesAt: "48 h after the poll passed" },
    },
    stake: {
      status: "specified",
      note: "the stake credential is specified; the illustrative deployment is not delegated yet",
    },
    proposals: [
      {
        id: "osc-audit",
        title: "Fund a security audit for the client library",
        summary: "45,000 ADA to the audit escrow, released on delivery.",
        author: "a maintainer",
        stage: "tally",
        tally: { yes: 210_000, no: 41_000, abstain: 9_000, unit: "GOV" },
        threshold: 180_000,
        deadline: "tally ends in 3 h",
      },
      {
        id: "osc-stipend",
        title: "Raise the monthly stipend ceiling",
        summary: "A spending bound change, so it registers a new cap script.",
        author: "the community",
        stage: "voting",
        tally: { yes: 88_000, no: 74_000, abstain: 6_000, unit: "GOV" },
        threshold: 120_000,
        deadline: "voting ends in 4 days",
      },
      {
        id: "osc-fee",
        title: "Rotate the ops beneficiary",
        summary: "Point the fee at the collective's own ops arm.",
        author: "the community",
        stage: "executed",
        resolvedAt: "epoch 510",
        effect: "The settings UTxO's fee beneficiary is updated after the apply delay.",
      },
    ],
  },

  {
    id: "tidal-yield",
    kind: "illustrative",
    name: "Tidal Yield",
    tagline: "A larger treasury run for native staking and venue yield.",
    about:
      "An illustrative treasury: a five-signer desk moves idle ADA into approved venues inside a per-epoch ceiling, while holders govern the ceiling and the fee terms.",
    address: "addr_test1wq…tidal",
    assets: [
      { asset: "ADA", amount: 2_400_000 },
      { asset: "USDCx", amount: 520_000 },
    ],
    epoch: { number: 512, spentAda: 140_000, spentByAsset: { USDCx: 12_000 } },
    bounds: {
      adaEpochCap: 400_000,
      assetEpochCaps: { USDCx: 50_000 },
      assets: ["ADA", "USDCx"],
      recipients: [
        {
          label: "SundaeSwap pool v3",
          kind: "script",
          credential: "a41a…b77e",
          note: "approved DEX venue",
        },
        {
          label: "FluidTokens lending",
          kind: "script",
          credential: "167b…7e1b",
          note: "approved lending venue",
        },
        {
          label: "the treasury itself",
          kind: "treasury",
          credential: "167b…7e1b",
          note: "a change output is always allowed",
        },
      ],
    },
    operators: {
      threshold: 3,
      total: 5,
      label: "the yield desk",
      members: [
        { label: "desk 1 — hardware key", credential: "10ff…2201" },
        { label: "desk 2 — hardware key", credential: "31ee…4402" },
        { label: "desk 3 — cold key", credential: "52dd…6603" },
        { label: "desk 4 — the trading bot", credential: "73cc…8804" },
        { label: "desk 5 — backup signer", credential: "94bb…aa05" },
      ],
    },
    feeTerms: {
      rateBps: 200,
      rateLabel: "2% of what actually moves",
      beneficiary: { label: "the manager", credential: "cc32…99e5" },
    },
    settings: { applyDelayLabel: "72 h", queued: null },
    stake: {
      status: "specified",
      note: "the stake credential is specified; the illustrative deployment is not delegated yet",
    },
    proposals: [
      {
        id: "ty-venue",
        title: "Approve a second lending venue",
        summary: "Add a venue credential to the recipient allow-list.",
        author: "the manager",
        stage: "voting",
        tally: { yes: 940_000, no: 310_000, abstain: 40_000, unit: "GOV" },
        threshold: 800_000,
        deadline: "voting ends in 3 days",
      },
      {
        id: "ty-cap",
        title: "Raise the USDCx epoch cap to 80,000",
        summary: "More room for the stablecoin leg.",
        author: "the community",
        stage: "executed",
        resolvedAt: "epoch 508",
        effect:
          "A new per-asset cap script is registered and the old one deregistered, through the wallet's governed permission update.",
      },
      {
        id: "ty-drain",
        title: "Send 200,000 ADA to a personal key",
        summary: "A compromised operator's attempt. Refused by the allow-list.",
        author: "an operator",
        stage: "defeated",
        resolvedAt: "epoch 504, closed without executing an effect",
      },
    ],
  },
];

export const findDao = (id: string) => daos.find((d) => d.id === id);
