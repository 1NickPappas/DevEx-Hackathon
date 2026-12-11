/**
 * The scenario rail. Each entry is a transaction someone tries to build, and
 * what the treasury's rules do with it.
 *
 * Two rules for this file:
 *   1. Every verdict here corresponds to an accept/refuse pair our contracts
 *      assert — on a Yaci devnet where a flow exists, in `aiken check`
 *      otherwise. `provenance` says which, at flow granularity (no invented
 *      check names).
 *   2. `rule` quotes the requirement itself, from
 *      openspec/changes/bounded-liquidity-dao/specs/.
 *
 * Nothing here is read from a chain, and the UI says so on every card.
 */

export type Verdict = "accepted" | "refused";

export type Group = "bounds" | "fees" | "governance" | "registry" | "staking";

export type AttemptLine = {
  role: string;
  value: string;
  note?: string;
  /** The line that decided the outcome. */
  blame?: boolean;
};

export type Scenario = {
  id: string;
  group: Group;
  actor: string;
  title: string;
  intent: string;
  attempt: AttemptLine[];
  verdict: Verdict;
  /** The rule that decided it, in the requirement's own words. */
  rule: string;
  why: string;
  provenance: string;
  /** Position in the guided tour, if it is on it. */
  tour?: number;
};

export const groupLabels: Record<Group, string> = {
  bounds: "Bounded execution",
  fees: "Service fees",
  governance: "Community governance",
  registry: "Upgradeability",
  staking: "Staking and yield",
};

export const scenarios: Scenario[] = [
  // ─── bounded execution ────────────────────────────────────────────────────
  {
    id: "pay-approved-venue",
    group: "bounds",
    actor: "the liquidity committee",
    title: "Pay an approved venue",
    intent: "Supply 40,000 ADA to the approved DEX pool, inside the epoch cap.",
    attempt: [
      { role: "input", value: "treasury UTxO — 1,000,000 ADA, 100,000 USDCx" },
      { role: "output", value: "40,000 ADA → SundaeSwap pool v3", note: "allow-listed script" },
      { role: "output", value: "960,000 ADA → treasury itself", note: "change back to the wallet" },
      { role: "signature", value: "3 of 5 operators" },
      { role: "reference", value: "settings UTxO — the M-of-N config" },
    ],
    verdict: "accepted",
    rule: "A spend MUST send value only to recipients whose payment credential is in the community-set allow-list, or back to the treasury itself.",
    why: "Every output is either an approved venue or the treasury; 40,000 ADA sits under the 50,000 ADA epoch cap; three signatures meet the floor. No vote needed — this is what the committee is for.",
    provenance: "Asserted on a Yaci devnet by the assemble flow — a real transaction, accepted by the wallet validator.",
    tour: 1,
  },
  {
    id: "unapproved-address",
    group: "bounds",
    actor: "a compromised operator",
    title: "Send to a personal address",
    intent: "Move 10,000 ADA out to an address the community never approved.",
    attempt: [
      { role: "input", value: "treasury UTxO" },
      { role: "output", value: "10,000 ADA → addr1q…9x4f (a personal key)", blame: true },
      { role: "signature", value: "3 of 5 operators", note: "the floor is met — it does not help" },
    ],
    verdict: "refused",
    rule: "A spend MUST send value only to recipients whose payment credential is in the community-set allow-list, or back to the treasury itself.",
    why: "The signatures are valid and the amount is trivial. It is refused anyway, because the destination is not in the allow-list — a signature floor cannot stop a majority that turns hostile, but a credential list can.",
    provenance: "Asserted on a Yaci devnet by the assemble flow — refused on-chain by the wallet validator.",
    tour: 2,
  },
  {
    id: "over-epoch-cap",
    group: "bounds",
    actor: "the liquidity committee",
    title: "Exceed the epoch cap",
    intent: "Rebalance 45,000 ADA — a legitimate venue, but the epoch is already 12,400 in.",
    attempt: [
      { role: "input", value: "treasury UTxO" },
      { role: "output", value: "45,000 ADA → SundaeSwap pool v3", note: "allow-listed" },
      { role: "accumulator", value: "epoch 512: 12,400 + 45,000 = 57,400 ADA", blame: true },
    ],
    verdict: "refused",
    rule: "The total ADA value leaving the treasury within one epoch MUST NOT exceed the community-set ADA cap.",
    why: "The destination is fine and the signatures are fine. The cumulative outflow for the epoch is not: 57,400 against a cap of 50,000. The cap is what makes a compromised committee expensive rather than fatal.",
    provenance: "Asserted on a Yaci devnet by the assemble flow — refused on-chain by the restriction script.",
    tour: 3,
  },
  {
    id: "token-over-cap",
    group: "bounds",
    actor: "the liquidity committee",
    title: "Exceed a token's cap",
    intent: "Lend 6,000 USDCx when the epoch already moved 1,200 and the cap is 5,000.",
    attempt: [
      { role: "output", value: "6,000 USDCx → FluidTokens lending", note: "allow-listed asset and venue" },
      { role: "accumulator", value: "USDCx epoch 512: 1,200 + 6,000 = 7,200", blame: true },
    ],
    verdict: "refused",
    rule: "For each allow-listed native asset, the total leaving the treasury within one epoch MUST NOT exceed that asset's community-set cap.",
    why: "ADA has a cap and so does every allow-listed token. Bounding one asset in units of another would make the bound depend on a price, and the treasury consults no oracle.",
    provenance: "Asserted in `aiken check` by the per-asset epoch cap tests, and exercised by the assemble flow's accumulator fixtures.",
  },
  {
    id: "non-allowlisted-asset",
    group: "bounds",
    actor: "the liquidity committee",
    title: "Move an asset that is not approved",
    intent: "Pay out 1,000 of a token the community never allow-listed.",
    attempt: [
      { role: "output", value: "1,000 HOOSKY → SundaeSwap pool v3", blame: true },
    ],
    verdict: "refused",
    rule: "Only assets in the community-set allow-list MUST be able to leave the treasury.",
    why: "The venue is approved, the asset is not. An allow-list on destinations is not enough on its own: a pool that accepts an arbitrary token would let value leave through a route the community never voted on.",
    provenance: "Asserted in `aiken check` by the asset allow-list tests, alongside the recipient list.",
  },
  {
    id: "below-the-floor",
    group: "bounds",
    actor: "a single operator",
    title: "Spend below the signature floor",
    intent: "Move 5,000 ADA with two signatures when three are required.",
    attempt: [
      { role: "output", value: "5,000 ADA → SundaeSwap pool v3", note: "approved venue, small amount" },
      { role: "signature", value: "2 of 5 operators", blame: true, note: "threshold is 3" },
    ],
    verdict: "refused",
    rule: "Every spend from the treasury MUST be authorized by at least M of the N configured operators.",
    why: "One operator cannot move funds, and neither can two. The threshold is read from the governed settings UTxO as a reference input, so it can be changed — by a vote, behind the timelock.",
    provenance: "Asserted on a Yaci devnet by the assemble flow, which mints the wallet at a 3-of-5 policy and attempts the spend below it.",
    tour: 4,
  },

  // ─── service fees ─────────────────────────────────────────────────────────
  {
    id: "fee-within-rate",
    group: "fees",
    actor: "the service provider",
    title: "Charge the governed fee",
    intent: "Take the operator's 2% on a 40,000 ADA movement.",
    attempt: [
      { role: "output", value: "40,000 ADA → SundaeSwap pool v3", note: "the movement" },
      { role: "output", value: "800 ADA → the approved beneficiary", note: "2% of what moved" },
      { role: "signature", value: "3 of 5 operators" },
    ],
    verdict: "accepted",
    rule: "For every asset the beneficiary receives, the amount received MUST NOT exceed `rate_bps` of that asset's net outflow from the treasury.",
    why: "The fee is a share of what actually moved, so it is impossible to charge for activity that did not happen. The comparison is exact integer arithmetic — no rounding in either party's favour.",
    provenance: "Asserted on a Yaci devnet by the assemble flow — a real transaction carrying a fee output inside the governed rate.",
    tour: 5,
  },
  {
    id: "fee-above-rate",
    group: "fees",
    actor: "the service provider",
    title: "Charge above the governed rate",
    intent: "Take 1,500 ADA on the same 40,000 ADA movement.",
    attempt: [
      { role: "output", value: "40,000 ADA → SundaeSwap pool v3" },
      { role: "output", value: "1,500 ADA → the approved beneficiary", blame: true, note: "the rate allows 800" },
    ],
    verdict: "refused",
    rule: "For every asset the beneficiary receives, the amount received MUST NOT exceed `rate_bps` of that asset's net outflow from the treasury.",
    why: "The beneficiary is approved and the movement is real — the fee is simply too large. The bound is per transaction and per asset, so neither ADA nor a token can be used to hide an over-charge.",
    provenance: "Asserted on a Yaci devnet by the assemble flow, refused on-chain by the fee script.",
  },
  {
    id: "fee-to-a-third-party",
    group: "fees",
    actor: "the service provider",
    title: "Redirect the fee",
    intent: "Pay the same amount, but to an address that is not the approved beneficiary.",
    attempt: [
      { role: "output", value: "800 ADA → addr1q…7k2m (not the beneficiary)", blame: true },
    ],
    verdict: "refused",
    rule: "A service fee MUST be paid only to a beneficiary in the community-set allow-list, and MUST NOT be payable to an arbitrary address.",
    why: "A fee is a payout with a name on it. Sending the same value elsewhere is not a fee the community agreed to — and the allow-list is what makes the audit trail meaningful.",
    provenance: "Asserted on a Yaci devnet by the assemble flow: a fee to a third party is not the named beneficiary's fee, so the cap does not bound it.",
  },
  {
    id: "no-movement-no-fee",
    group: "fees",
    actor: "the service provider",
    title: "Charge a fee for nothing",
    intent: "Take a fee in a transaction where the treasury moves nothing.",
    attempt: [
      { role: "output", value: "200 ADA → the approved beneficiary", blame: true },
      { role: "movement", value: "net outflow for ADA: 0" },
    ],
    verdict: "refused",
    rule: "For every asset the beneficiary receives, the amount received MUST NOT exceed `rate_bps` of that asset's net outflow from the treasury, so no movement means no fee.",
    why: "The rule is a bound on a share, and a share of zero is zero. This is what stops a beneficiary from being paid out of the treasury's principal rather than out of its activity.",
    provenance: "Asserted in `aiken check` by the fee cap tests — the zero-outflow case is a distinct anchor, not a special case in code.",
  },

  // ─── community governance ─────────────────────────────────────────────────
  {
    id: "stake-and-vote",
    group: "governance",
    actor: "a token holder",
    title: "Stake, then vote",
    intent: "Stake 200,000 governance tokens and vote on the live proposal.",
    attempt: [
      { role: "input", value: "200,000 GOV from the holder's key" },
      { role: "output", value: "position UTxO — owner by proof-of-spend" },
      { role: "vote", value: "option 0, weight 200,000" },
    ],
    verdict: "accepted",
    rule: "A holder SHALL stake governance tokens into a position UTxO whose owner is established by proof-of-spend, and voting weight MUST equal the tokens staked.",
    why: "Weight is the staked amount and ownership is proven by spending the position — there is no registry of voters to maintain and no key the DAO has to trust.",
    provenance: "Asserted on a Yaci devnet by the assemble and govern flows: stake positions are created, voted with, and tallied.",
    tour: 6,
  },
  {
    id: "two-polls-largest-not-sum",
    group: "governance",
    actor: "a token holder",
    title: "Vote on two proposals at once",
    intent: "Commit 200,000 to one poll and 80,000 to another, and see what is locked.",
    attempt: [
      { role: "commitment", value: "poll A: 200,000 GOV" },
      { role: "commitment", value: "poll B: 80,000 GOV" },
      { role: "locked", value: "200,000 GOV", note: "the largest commitment, not the sum" },
    ],
    verdict: "accepted",
    rule: "While a proposal is live, a holder's staked tokens MUST be locked, and the locked amount MUST be the holder's largest single commitment rather than the sum of their commitments.",
    why: "Summing would force a holder to choose one proposal to support. Taking the largest single commitment means voting twice costs nothing extra — the same rule that makes a large holder's vote heavy does not make their second opinion expensive.",
    provenance: "Asserted in `aiken check` by the stake-lock tests, including the literal contrast case (a withdrawal above the sum of three locks but within the largest), each anchor checked by mutating the logic.",
    tour: 7,
  },
  {
    id: "cancel-before-the-cutoff",
    group: "governance",
    actor: "a voter",
    title: "Cancel a vote in time",
    intent: "Withdraw a vote while there is still room before voting ends.",
    attempt: [
      { role: "withdrawal", value: "the vote's stake lock released" },
      { role: "certificate", value: "burn the vote NFT" },
      { role: "reference", value: "the poll UTxO, read not spent" },
      { role: "validity", value: "upper bound before the cutoff opens" },
    ],
    verdict: "accepted",
    rule: "Cancelling a vote MUST be rejected within a cutoff window before voting ends, so a close decision cannot be flipped at the last second.",
    why: "The cutoff bounds the *rejection*, not the cancellation. Before it opens, a voter may change their mind; the poll stays live and untouched.",
    provenance: "Asserted on a Yaci devnet by the cancel flow — the poll UTxO is still live at its address after the cancel.",
    tour: 8,
  },
  {
    id: "cancel-inside-the-cutoff",
    group: "governance",
    actor: "a voter with a decisive stake",
    title: "Cancel at the last second",
    intent: "Withdraw a vote just before voting ends, which would drop the tally under the execute threshold.",
    attempt: [
      { role: "withdrawal", value: "the vote's stake lock released" },
      { role: "reference", value: "the poll UTxO, read not spent" },
      { role: "validity", value: "opens after voting ends", blame: true },
    ],
    verdict: "refused",
    rule: "Cancelling a vote MUST be rejected within a cutoff window before voting ends, so a close decision cannot be flipped at the last second.",
    why: "This is the griefing window: a large holder watches the tally, waits until the last moment, and withdraws to kill a proposal that was about to pass. Inside the cutoff the vote script refuses — and the poll closes with the tally standing.",
    provenance: "Asserted on a Yaci devnet by the cancel flow: the last-second cancel is refused by the vote script, and the vote is then tallied with the original tally standing.",
    tour: 9,
  },
  {
    id: "propose-zero-delay",
    group: "governance",
    actor: "a proposal author",
    title: "Propose a zero-second delay",
    intent: "Install a change to the bounds with no waiting period.",
    attempt: [
      { role: "output", value: "settings UTxO — apply_delay: 0 s", blame: true },
    ],
    verdict: "refused",
    rule: "A bound MUST NOT be settable to a value that defeats it. The settings predicate rejects, on-chain, a zero-second or sub-floor apply delay and an out-of-band fee rate.",
    why: "The timelock is only a protection if it cannot be voted away instantly. The predicate enforces a floor on the delay itself, so no proposal can install a zero-second window and then change everything inside it.",
    provenance: "Asserted in `aiken check` (settings and registry predicate tests) and proven in Lean against the compiled handlers.",
  },
  {
    id: "apply-behind-the-timelock",
    group: "governance",
    actor: "the community",
    title: "Apply an approved change",
    intent: "Move the fee rate from 200 to 350 bps after the poll passed.",
    attempt: [
      { role: "input", value: "settings UTxO — the queued value" },
      { role: "output", value: "settings UTxO — fee rate 350 bps" },
      { role: "withdrawal", value: "the DAO-authorised apply (withdraw-0)" },
      { role: "validity", value: "one delay after the proposal" },
    ],
    verdict: "accepted",
    rule: "The operator M-of-N config and the service-fee terms are carried by community-governed settings UTxOs, read by the wallet and by the fee script as reference inputs, and change only through Propose → apply delay → Apply.",
    why: "The apply needs no key of ours: it is authorised by the DAO's own governance, which is why the delay cannot be skipped by whoever submits the transaction.",
    provenance: "Asserted on a Yaci devnet by the govern flow: the change queues, waits out the timelock, then applies, and the post-delay apply needs no key.",
  },

  // ─── upgradeability ───────────────────────────────────────────────────────
  {
    id: "repoint-the-adapter",
    group: "registry",
    actor: "the community",
    title: "Repoint the adapter",
    intent: "Point the treasury's liquidity logic at an upgraded venue contract.",
    attempt: [
      { role: "reference", value: "registry UTxO — adapter → new delegate" },
      { role: "withdrawal", value: "the DAO-authorised repoint (withdraw-0)" },
      { role: "note", value: "no treasury UTxO moves" },
    ],
    verdict: "accepted",
    rule: "The adapter's active logic MUST be resolvable through a governed registry, so the community can point it at an upgraded venue contract without moving treasury UTxOs.",
    why: "The treasury keeps its address, its bounds and its history; only the registry's mapping changes. Upgrading a venue does not mean migrating a vault.",
    provenance: "Asserted on a Yaci devnet by the registry flow: the repoint is governed, the new delegate is the one that runs, and the DAO authorises it.",
    tour: 10,
  },
  {
    id: "repoint-without-the-dao",
    group: "registry",
    actor: "an operator",
    title: "Repoint without a vote",
    intent: "Change the registry mapping with operator signatures only.",
    attempt: [
      { role: "reference", value: "registry UTxO — adapter → attacker's script", blame: true },
      { role: "signature", value: "3 of 5 operators", note: "not enough — this path is the DAO's" },
    ],
    verdict: "refused",
    rule: "A registry change MUST require the DAO's authorization and MUST take effect only after the mandatory delay.",
    why: "Operators are bounded executors, not administrators. If they could repoint the adapter they could choose which script validates their own spends — the bounds would then be whatever they say they are.",
    provenance: "Asserted on a Yaci devnet by the registry flow: unauthorised gates are refused, and the queued change is unreadable until the delay passes.",
    tour: 11,
  },
  {
    id: "sub-floor-deployment",
    group: "registry",
    actor: "the community",
    title: "Register a sub-floor delay",
    intent: "Publish a bounds script whose own apply delay is under the floor.",
    attempt: [
      { role: "mint", value: "registry NFT for a script with apply_delay below the floor", blame: true },
    ],
    verdict: "refused",
    rule: "A degenerate parameter set — a non-positive cap or period — is rejected on-chain at registration, by the restriction script's own parameter predicate in its `publish` handler, so such a script can never enter the wallet.",
    why: "The script validates its own parameters at registration, so a badly parameterised bound cannot be published at all. Nothing downstream has to check it, and nothing can forget to.",
    provenance: "Asserted on a Yaci devnet by the registry flow (the deployment floor is enforced at mint) and in `aiken check` by the predicate tests.",
  },
  {
    id: "register-the-adapter-for-itself",
    group: "registry",
    actor: "the community",
    title: "Register the adapter for itself",
    intent: "A well-formed registry entry that happens to name the adapter as its own delegate.",
    attempt: [
      { role: "reference", value: "registry UTxO — adapter → adapter", blame: true },
      { role: "withdrawal", value: "the adapter's own withdrawal satisfies the check it demands" },
    ],
    verdict: "accepted",
    rule: "The adapter's active logic MUST be resolvable through a governed registry.",
    why: "This one is admitted, and it is worth understanding why. The forwarder requires the registered delegate to run; registering itself means its own withdrawal satisfies that requirement, with no independent script validating anything. The registry decides *which* script must run — nothing in it can make that script a good one. That is why registering a delegate is a governance act, not a configuration detail.",
    provenance: "Asserted on a Yaci devnet by the registry flow, and the same property is pinned in Lean against the compiled handler.",
    tour: 12,
  },

  // ─── staking and yield ────────────────────────────────────────────────────
  {
    id: "harvest-into-the-treasury",
    group: "staking",
    actor: "anyone",
    title: "Harvest staking rewards",
    intent: "Withdraw the rewards the treasury's stake credential has accrued.",
    attempt: [
      { role: "withdrawal", value: "rewards accrued to the treasury's stake credential" },
      { role: "output", value: "the same amount → the treasury's script address" },
    ],
    verdict: "accepted",
    rule: "The treasury's stake credential SHALL stay delegated so idle ADA earns native staking rewards without lockup or slashing risk.",
    why: "No vote and no signature floor: the rule forces the withdrawn lovelace into an output at the treasury's own address carrying the wallet's datum, so the only thing a harvest can do is pay the treasury. A griefer would be paying a fee to donate.",
    provenance: "In progress: the stake validator is being written now. Delegation itself is proven on a devnet — a spend in bounds cannot move the treasury off its base address.",
  },
  {
    id: "harvest-elsewhere",
    group: "staking",
    actor: "a compromised operator",
    title: "Harvest to somewhere else",
    intent: "Withdraw the rewards to an address that is not the treasury.",
    attempt: [
      { role: "withdrawal", value: "rewards accrued to the treasury's stake credential" },
      { role: "output", value: "→ addr1q…3p8v (an operator's key)", blame: true },
    ],
    verdict: "refused",
    rule: "The treasury's stake credential SHALL stay delegated so idle ADA earns native staking rewards without lockup or slashing risk.",
    why: "A key-controlled stake credential would make the reward account drainable by whoever holds the key. A script credential that only pays the treasury is what makes delegation safe to automate — and what makes the harvest permissionless.",
    provenance: "In progress: the stake validator is being written now, with this refusal as one of its accept/refuse pairs.",
  },
];

export const byId = (id: string) => scenarios.find((s) => s.id === id);
export const tour = scenarios
  .filter((s) => s.tour !== undefined)
  .sort((a, b) => (a.tour ?? 0) - (b.tour ?? 0));
