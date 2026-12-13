# Design

## Context

See `proposal.md` for motivation and `specs/` for the required behavior. Constraints that shape the approach:

- **The library's DAO is composed end to end.** `contracts-library-aiken` 0.2.0 is pinned in `on-chain/aiken.toml`, and the real DAO round in `off-chain/scripts/treasury/govern.ts` deploys the library DAO and runs propose → vote → tally → close against it. The off-chain MeshJS builders (`@contracts-library/meshjs`) are wired; the devnet is Yaci.
- **Cardano validators are immutable and content-addressed.** Logic cannot change in place, so "upgradeability" must be an indirection, not a mutation.
- **eUTxO.** State lives in UTxOs guarded by predicates over the whole transaction; composability requires each validator to assert only about its own UTxOs, its authorization, and the validity range (`docs/reports/contracts-library.md`).
- **The library is beta / unaudited** ("ready-to-audit"), and some parameters are compile-time (notably `smart_wallet.admin`).
- **Target:** preprod for the demo; a local Yaci devnet for integration tests.

## Goals / Non-Goals

**Goals:**

- A treasury that holds ADA + native tokens and whose every spend is bounded **on-chain** by community-set policy.
- Operators (a committee or a bot) execute rebalances **without** a per-action vote and **without** custody.
- A DEX/lending adapter that is **repointable** by governance without moving treasury funds.
- The three forks the reference library lacks, each proven with Lean-Blaster.

**Non-Goals:**

- An automated rebalancing strategy or trading bot (a manual operator transaction is enough for the MVP).
- Mainnet deployment or an audit.
- Reimplementing the library contracts; we compose and fork narrowly.
- A dApp frontend.

## Decisions

### D1 — Compose the library, fork only what is missing

Use `settings`, `smart_wallet`, `dao`, and `upgradeability` as-is; fork only `settings` (datum predicate), `dao` vote (cancel deadline), and add one `smart_wallet` restriction script (per-asset cap).

- **Why:** the library already ships the exact bounds primitives (`full_recipient_allow_list`, `lovelace_spending_period_limit`, `asset_allow_list`, `fee_cap`, `recipient_datum_check`) and the governance/lifecycle machinery.
- **Alternatives considered:** (a) write a bespoke treasury validator — rejects the community-set-bounds requirement and duplicates audited-shaped logic; (b) fork the whole library — maximal divergence, no upstream fixes.

### D2 — Bounds are delegated restriction scripts on the wallet, policy lives in `settings`

The treasury is one `smart_wallet` UTxO; each bound is a **withdraw-0 staking script** the wallet runs on every spend. The community-set parameters (allow-list, caps, delay) live in a `settings` UTxO read by **reference input**.

- **Why:** keeps the spending script ignorant of individual restrictions (open-ended, composable) and lets the community change policy without redeploying the wallet.
- **Alternative:** encode all bounds directly in a bespoke spending validator — couples policy to code and forces a migration per change.

### D3 — Governance sets policy; the wallet executes

`dao` (stake/proposal/vote + an effect script) is the `propose_auth`/`apply_auth` for the `settings` instance, so a bounds change is a **DAO proposal → winning effect → `Propose` → delay → `Apply`**.

- **Why:** one governance path for every bound, and the mandatory timelock comes from `settings`'s `Propose`/`Apply` split rather than new code.
- **Wiring, and a hash cycle to avoid:** the settings instance pins `propose_auth = Script(effect_hash)`, so the effect is *not* parameterised by the settings hash — that would be `s ← e ← s`, with no fixed point to deploy (verified: iterating a "deploy, read the hash back, re-apply" order over six rounds does not converge). The effect identifies the settings UTxO among its own inputs instead: the input whose payment credential is a script hash that also mints the one-shot settings token that input carries. An instance mints its token under its own policy, so that pair names it without pinning it. The value-binding is unaffected — the poll is still bound to the exact `expected` value compiled into the effect, which is what makes a vote non-substitutable.

### D4 — Fork `settings` only for the datum predicate

A `settings` instance accepts all values by default; our fork adds `validate_datum` rejecting a zero-second `apply_delay` or an unbounded cap (patterned on `settings/typed.ak`).

- **Why:** minimal divergence; the rest of the settings lifecycle is reused.
- **Alternative:** a separate "policy checker" script the applier must call — easier to omit, so weaker.

### D5 — Fork the DAO vote validator for a pre-deadline cancel lock

The reference `Cancel` branch has no deadline; our fork rejects cancellation inside a configurable cutoff window before `voting_end`.

- **Why:** the spec's own limitation ("vote cancellation has no deadline") is exactly the griefing vector Blueprint B must close.
- **Alternative:** rely on off-chain norms — not enforceable on-chain.

### D6 — Per-asset epoch cap as a new restriction script

Fork `lovelace_spending_period_limit_logic` (stateful, per-interval) to cap a **native asset** keyed on policy id + asset name.

- **Why:** the reference period limit is lovelace-only, but the treasury is multi-token.
- **Alternative:** restrict to ADA caps and use the asset allow-list for the rest — leaves tokens uncapped.

### D7 — Upgradeability via a registry instance + a forwarder adapter

The adapter is a thin **forwarding** validator whose active logic is the delegate hash for its own hash in a `settings` registry (`Map<own_hash, delegate_hash>`); the registry instance is community-governed and **not closable** (closing would brick forwarders).

- **Why:** repoints logic after a timelock without migrating treasury UTxOs; forced (not opt-in) so users keep one stable address.
- **Alternative:** opt-in migration per user — the treasury would have to move every UTxO.

### D8 — Authorization is a pluggable Credential

The DAO (or the wallet) stands in as the `owner`/`admin`/`propose_auth` via the library's authorization abstraction (a `Credential`, satisfied by calling another script), rather than hard-wiring a key.

- **Why:** the library's stated goal is to compose equally with a key, a multisig, a DAO, or a smart wallet.
- **Caveat:** `smart_wallet.admin` is a compile-time parameter; a DAO-as-admin requires a spend/mint-capable admin script (see Risks).

### D9 — DeFi venue: Minswap V2 on preprod, adapter-shaped

The MVP deploys treasury funds to a **Minswap V2** order (`success_receiver` = our script + datum) as the DEX leg; **FluidTokens** is the lending leg if addresses are obtainable.

- **Why:** Minswap V2 is the only listed venue with a documented **preprod** deployment, published hashes + blueprint, and an order datum that supports a **script owner/canceller** and a datum-bearing receiver (`docs/reports/cardano-defi.md`).
- **Alternatives:** SundaeSwap V3 (most expressive datum, **no preprod** — stretch/preview or self-deploy); Lenfi (too small/undocumented).

### D10 — Multi-token handling

One wallet UTxO holds all assets; the allow-list is keyed on **script credentials**, the asset allow-list on **policy id**, and the per-asset cap on **policy id + asset name**. Each position is one **tagged** UTxO (unique NFT / distinct datum).

- **Why:** venue order datums are pair-scoped and positions returning to one address must not merge.

### D11 — The DAO administers the wallet via a minimal admin script

`smart_wallet.admin` is a compile-time `Credential`, and a script credential is satisfied by a withdraw-0. The wallet's admin is therefore a **minimal admin withdrawal script that forwards to the DAO's authorization**, so closing/updating the wallet needs a DAO decision, not a key.

- **Why:** keeps custody community-controlled (no single key can close the wallet), and the library's authorization abstraction is designed for exactly this.
- **Alternative:** a fixed operator key for the MVP — simpler but hands a single key the power to close the wallet.

### D12 — The registry lives in its own settings instance

The upgradeability registry is a **separate `settings` instance** (its own NFT), not shared with the bounds instance.

- **Why:** the registry's `current` is registry-shaped (`Map<ScriptHash, ScriptHash>`), while the bounds instance holds treasury policy; sharing couples two unrelated governance lifecycles and forces one `Close` policy on both.
- **Alternative:** one instance for both — fewer deployments, but a single `Close` would brick forwarders and policy/registry changes would share a timelock.

### D13 — Revenue is a governed, capped, allow-listed service fee

The treasury pays the operator a **management fee** (annual rate on AUM) and a **performance fee** (share of yield above a benchmark), realized as a bounded spend to an **allow-listed beneficiary** and enforced by a fee restriction script; the rates, benchmark and beneficiary live in the settings instance.

- **Why:** the precedent set is explicit — kpk charges **≈0.5%/yr** for exactly this proposition (ENS Endowment), and nobody charges for the *primitive* (`docs/reports/business-precedents.md`). The fee must be on-chain bounded for the same reason the treasury is: so the community can prove what the operator can take.
- **Alternatives considered:** (a) off-chain invoicing / governance-approved withdrawals — simpler but not a *product* fee and not enforceable; (b) a fee switch on venue fees — we own no venue.

### D14 — Multi-tenant deployment

Each client is an independent set of instances (settings + wallet + DAO + registry), stood up by one parameterized deploy flow; the beneficiary is per-instance.

- **Why:** treasury-as-a-service means many clients; instances must not share a settings UTxO or a governance lifecycle.
- **Alternative:** a shared multi-tenant contract — one blast radius, and the library's contracts are single-instance by design (one NFT per settings).

### D15 — The operator mandate is revocable

The community can rotate operators and the service provider on-chain (`UpdatePermissions`), and can close the wallet.

- **Why:** "you can leave" is what makes charging for operation without custody sellable — it is the property kpk sells. A mandate that cannot be revoked is a custody risk by another name.
- **Trade-off:** rotation costs a governance round (propose → delay → apply); acceptable against the risk it removes.

### D16 — The core is a public good

The composed contracts ship open-source with no licence fee; revenue comes only from the managed service and hosted operations.

- **Why:** Safe and Zodiac both proved that charging for the permissions primitive is not viable — Zodiac's contracts are free and keep working after cancellation, while Zodiac SaaS and Safe Pro charge for *operations around* them (`docs/reports/business-precedents.md` §4). It is also how we win the primitive.

## Risks / Trade-offs

- **Unaudited dependency** → pin `contracts-library-aiken` and `@contracts-library/meshjs` together (0.2.0); scope an audit before mainnet.
- **`smart_wallet.admin` is compile-time** → use a spend/mint-capable admin script (e.g. the DAO) or accept a fixed key for the MVP and document it.
- **Per-asset cap is a fork** → extra on-chain code; keep it minimal and prove it with Lean-Blaster.
- **Registry must not be closable** → fork away `Close` for the registry instance; assert it in a test.
- **DeFi integration risk** (batcher availability, datum shape, reference-script UTxOs) → prefer the venue with a documented preprod deployment; keep the adapter venue-agnostic so a fallback is a registry change.
- **Formal scope** → prove only the three forks against their compiled UPLC; the library contracts are out of scope.
- **Execution budget** → many delegated withdrawal scripts cost budget per spend; keep the MVP set small (allow-list, caps, fee cap, datum check).

## Migration Plan

1. Deploy the fork contracts to a local Yaci devnet; run integration tests.
2. Deploy to preprod: mint the settings NFT + seed the settings UTxO, deploy the wallet, the DAO, and the registry; record addresses.
3. Fund the treasury; delegate its stake credential to a stake pool (baseline yield).
4. Run the demo script (`docs/mvp.md` §9).
5. **Rollback:** all contracts are immutable and independent; a faulty deployment is abandoned by deploying a fresh instance and repointing the registry — no user funds are trapped because the treasury is re-created and re-funded.

## Open Questions

- The **lending venue's contracts**: FluidTokens is the target (its docs allow a script owner and a script lender bond), but it publishes no addresses; if its contracts cannot be obtained, the lending leg falls back to any venue with published, integrable contracts. Resolved as a task (6.1), not a design blocker.
- The **cutoff window and cap values** are deployment parameters, not design decisions — set per deployment.
