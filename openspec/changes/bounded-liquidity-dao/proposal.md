# Proposal

## Why

Cardano scores **43.8/100** on *"multisig, smart account and Treasury tooling"* — the weakest category in AlphaGrowth's *Cardano DeFi Ecosystem Audit* (PRIME Phase 1, Sep 2026) — while holding **~$187M** in a protocol treasury and **~$56M** in stablecoins. DeFi DAOs face a dilemma: vote on every rebalance (too slow to react) or put the treasury in a plain team multisig (signers can drain it or send funds anywhere). We resolve it by splitting **community-set policy** from **bounded operator execution**, built on IOG's ContractsLibrary — the Cardano analogue of Safe + Zodiac. This is a business, not a demo: we sell the **managed service** (the kpk/Karpatkey model — ≈0.5%/yr to run a treasury inside the client's own account), **never** a licence on the primitive, and the core contracts ship as a public good. See [`docs/business-case.md`](../../../docs/business-case.md).

## What Changes

- Adopt IOG's [ContractsLibrary](https://github.com/input-output-hk/contracts-library) contracts as the on-chain foundation: `settings`, `smart_wallet`, `dao`, `upgradeability` (pinned `contracts-library-aiken` 0.2.0).
- Introduce a **bounded treasury**: one `smart_wallet` UTxO holding ADA + native tokens, spendable only when an M-of-N signature floor **and** a set of delegated restriction scripts approve. The bounds live in a `settings` UTxO the community governs.
- Introduce **DAO governance** wired to the bounds: token holders stake → propose → cosign → vote; the winning option's **effect** script proposes/applies settings changes behind a mandatory delay.
- Introduce a **liquidity adapter** that deploys treasury funds to approved DeFi venues (MVP: Minswap V2 on preprod), **repointable** through an `upgradeability` registry without migrating treasury UTxOs.
- Add the three forks the reference library lacks:
  - a `settings` **datum predicate** rejecting a zero-second `apply_delay` or an unbounded spending cap;
  - a **pre-deadline vote-cancel lock** in the `dao` vote validator, so a close decision cannot be flipped at the last second;
  - a **per-asset** epoch spending cap (the reference period limit is lovelace-only).
- Baseline yield: the treasury's stake credential stays delegated to a stake pool (native staking, no lockup).
- Add a **service fee** the community governs: a management fee on AUM and a performance fee on yield above a benchmark, **capped** and payable only to an **allow-listed** beneficiary — so the product can charge for operating without custody.
- Support **multi-tenant** deployment (each client gets its own settings + wallet + DAO + registry) and a **revocable operator mandate**: the DAO can rotate operators and the service provider on-chain.

## Capabilities

### New Capabilities

- `bounded-treasury`: the treasury wallet and the community-set bounds it enforces on every spend — M-of-N floor, recipient allow-list keyed on script credentials, per-epoch caps (ADA and per-asset), and the mandatory timelock on bound changes.
- `dao-governance`: token-holder governance that sets the bounds — stake positions, proposals, votes, effect execution, and the pre-deadline cancellation lock.
- `liquidity-adapter`: moving treasury funds into approved DEX/lending venues within the bounds, and repointing the adapter's logic via a governed, timelocked registry.
- `service-fees`: charging the treasury a governed, capped service fee (management on AUM, performance on yield) to an allow-listed beneficiary — the product's revenue mechanism.

### Modified Capabilities

<!-- none: the project has no specs yet (openspec/specs/ is empty). -->

## Impact

- **On-chain** (`on-chain/`, Aiken): forks of `settings` (datum predicate) and `dao` vote (cancel deadline); wiring of `smart_wallet` with restriction scripts, including a new per-asset period-limit script; a `settings` instance used as the `upgradeability` registry. Depends on `contracts-library-aiken` 0.2.0.
- **Off-chain** (`off-chain/`, MeshJS): builders to deploy the four contracts and to drive operator spends and governance rounds. Depends on `@contracts-library/meshjs` 0.2.0.
- **Devnet / preprod**: the four contracts deployed on a local Yaci devnet for integration tests and on **preprod** for the demo.
- **Formal** (`formal-methods/`): Lean-Blaster properties for the three forks against their compiled UPLC.
- **Docs**: scoped by [`docs/mvp.md`](../../../docs/mvp.md); the commercial case (market, precedents, pricing, revenue scenarios) in [`docs/business-case.md`](../../../docs/business-case.md); evidence in [`docs/reports/`](../../../docs/reports/).
