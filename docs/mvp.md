# MVP — Blueprint B: Bounded Community-Run Liquidity & Yield DAO

> Companion reports: [`reports/contracts-library.md`](reports/contracts-library.md) (the IOG building blocks),
> [`reports/cardano-defi.md`](reports/cardano-defi.md) (DEX / lending venues),
> [`reports/safe.md`](reports/safe.md) and [`reports/zodiac.md`](reports/zodiac.md) (the EVM prior art).

## 1. Thesis

A shared Cardano treasury that the **community owns** and whose **safety rules the community sets on-chain**, while **designated operators (a committee or a bot) manage yield and liquidity day-to-day without being able to steal or misallocate funds**. It combines **community-run governance** (`dao` + `settings`) with **bounded execution** (`smart_wallet`) so you get the speed of active asset management with strict, *on-chain-enforced* guardrails — the Cardano analogue of **Safe + Zodiac** scoping operator allowances and allow-listing dApps on Ethereum.

## 2. The problem it addresses

- Cardano scores **43.8 / 100** in multisig, smart-account and treasury tooling, and liquidity deployment is a known barrier.
- The DeFi-DAO dilemma: **vote on every rebalance → too slow**; **put the treasury in a plain team multisig → signers can drain it**.
- Blueprint B resolves it by splitting *policy* (community, slow, on-chain) from *execution* (operators, fast, bounded).

## 3. The four pieces

| Piece | Contract(s) | Role |
|---|---|---|
| **The community sets the bounds** | `settings` | The allow-list (approved script addresses), the per-epoch spending cap, the mandatory timelock — all in one NFT-guarded Settings UTxO. |
| **The bounded treasury** | `smart_wallet` | Funds live in the wallet UTxO behind an M-of-N floor **plus** delegated restriction scripts. |
| **Governance** | `dao` | Token holders stake → propose → cosign → vote; the winning option's **effect script** applies the change. |
| **Adapt without migrating** | `upgradeability` | A registry maps the liquidity adapter's stable hash → its active logic; the DAO repoints it (governed + timelocked) when a DEX/lending protocol upgrades. |

Plus **pluggable authorization** everywhere (`authorization`, experimental): the DAO's `owner`/`delegatee`, the settings `propose_auth`/`apply_auth`, and the wallet `admin` are all `Credential`s — a key, a multisig, the DAO, or the smart wallet.

### 3.1 Our three custom rules (forks)

1. **No 0-second delay, no unlimited cap** — a custom `settings.validate_datum` (forked like `settings_typed`) rejects any settings value whose `apply_delay` is below a floor or whose cap is absent/"unlimited".
2. **Pre-deadline vote lock** — a fork of the `dao` vote validator's `Cancel` branch rejects cancellation inside a **cutoff window** before `voting_end`, so a voter cannot cancel at the last second to flip a close decision. (The reference DAO has no cancel deadline.)
3. **Per-asset epoch cap** — a stateful `smart_wallet` restriction forked from `lovelace_spending_period_limit_logic` that caps a **token** (not just ADA) per epoch, since the reference limit is lovelace-only.

## 4. Architecture

```mermaid
flowchart TB
  subgraph GOV["Governance — community (dao)"]
    ST[stake positions] --> PR[proposal] --> VO[vote] --> EF[effect script]
  end
  EF -->|Propose / Apply| SET["Settings UTxO<br/>bounds + registry"]
  subgraph TRE["Treasury — bounded execution (smart_wallet)"]
    SW["smart_wallet UTxO<br/>ADA + USDCx / USDM / DJED"]
    R1["full_recipient_allow_list"]
    R2["lovelace_spending_period_limit<br/>+ per-asset cap"]
    R3["asset_allow_list"]
    R4["fee_cap"]
  end
  SET -.->|reference input: members, bounds| SW
  SET -.->|reference input: thresholds, timings| PR
  SW -->|Spend, within bounds| AD["Liquidity adapter<br/>(upgradeability forwarder)"]
  AD --> DEX["DEX pool script"]
  AD --> LEND["Lending script"]
  SET -.->|registry: repoint adapter| AD
```

## 5. Multi-token treasury

The treasury is **one `smart_wallet` UTxO holding ADA + native tokens** (e.g. USDCx, USDM, DJED). Rules that scale across tokens:

- **Which assets may move** — `asset_allow_list` (delegated as a spender *and* as a depositor).
- **Where they may go** — `full_recipient_allow_list` / `payment_staking_allow_list`, keyed by the approved **script** credentials (the DEX/lending scripts).
- **How much per epoch** — `lovelace_spending_period_limit` for ADA; our per-asset fork (§3.1.3) for tokens.
- **What datum a script recipient must see** — `recipient_datum_check`, so liquidity lands in the pool under a datum the pool accepts (not locked forever).

Governance token is separate: the DAO's `staked_token_*` parameters name the governance token staked into positions; the treasury assets are what the operators move.

## 6. DeFi venues (adapter design)

The operators move treasury funds into **DEX liquidity** and **lending** venues. The key design choice is to **not** hard-wire a venue into the treasury:

- The **allow-list names the venue's script credential** (the DEX pool script / lending script), so the wallet can only pay the approved script, with an approved datum.
- The **liquidity adapter** is an `upgradeability` **forwarder**: its address/hash is stable, its logic is repointed via the settings registry (governed + timelocked). A DEX v2 upgrade is a registry change, not a treasury migration.
  Our `on-chain/validators/treasury_liquidity_adapter.ak` is the **declaration** the library's supported `forward.validate_forward` needs (the package ships no validator); under the same parameters it compiles to the library's example forwarder's hash, so our upgradeability contribution is the registry's datum policy, not the glue.
- Because the venue's positions come back as UTxOs at a script, the adapter (or a per-venue logic script) validates the round-trip.

**Venue choice** — full evidence in [`reports/cardano-defi.md`](reports/cardano-defi.md):

- **DEX (primary): Minswap V2 on preprod.** The only venue with (a) a *documented* preprod deployment including reference-script UTxOs, (b) published script hashes **and** a CIP-57 blueprint, and (c) an order datum that explicitly supports a **script owner/canceller** and a **datum-bearing success receiver** — exactly what the adapter needs. Adapter tx: wallet UTxO → order script (`success_receiver` = our script + datum) → the batcher scoops → the LP-token UTxO lands back at our script.
- **DEX (stretch): SundaeSwap V3 on preview.** The most expressive datum (`MultisigScript` owner with a `Script` branch, `Destination::Self`, per-order `max_protocol_fee`), but **no preprod deployment** (SDK / Tx3 profiles ship preview + mainnet). Use only if we accept preview, or self-deploy V3 to Yaci.
- **Lending: FluidTokens** if we can obtain addresses — the only lender whose docs state that both the pool owner and the lender bond may be a **script** with a datum. **Surf Lending** is the better product but publishes no integrable contracts; **Lenfi** is too small/undocumented for the MVP.

> Naming correction: **"Surlend" is not a live Cardano protocol** — the intended venue is **Surf Lending** (ex-Flow Lending). It publishes no contracts, so it is **not integrable** for the MVP.

Position handling (from the report): order datums are **pair-scoped** (two assets), and each position must be **one tagged UTxO** (unique NFT / distinct datum) so two positions returning to the same script address are not merged — the adapter script validates the LP-in/LP-out round-trip.

## 7. MVP scope

### In scope

- **Deploy the four library contracts** on **preprod**: a `settings` instance (with our `validate_datum`), a `smart_wallet` treasury, the `dao` (stake/proposal/vote + a `poll_effect`), and an `upgradeability` registry.
- **Wire the bounds**: allow-list of one DEX script + one lending script; an epoch cap; a timelock.
- **One real operator action**: supply treasury funds to the approved DEX pool **within** the bounds (Protocol-Owned Liquidity), and show it **succeed**.
- **One blocked action**: an over-cap withdrawal and/or a transfer to an unapproved address, shown **rejected on-chain**.
- **One governance round-trip**: propose a cap change → show it queues behind the timelock → apply it; and demonstrate the **pre-deadline vote lock**.
- **Baseline yield**: the treasury's stake credential delegated to a stake pool (native staking, no lockup).

### Out of scope (MVP)

- Automated rebalancing strategy / off-chain bot (we demo a manual operator transaction).
- Mainnet deployment; full audit; multi-venue routing.
- The `dao`'s full effect-script zoo (we ship one effect); `vesting` lockups; event-triggered assets.
- A dApp frontend (optional stretch: a CIP-30 wallet panel).

## 8. Deliverables & milestones

| # | Milestone | Done when |
|---|---|---|
| M0 | **Specs** | The four contracts + forks are described in `openspec/specs/` (Requirements + Scenarios), via `/openspec-propose`. |
| M1 | **On-chain wiring** | `aiken build` compiles our settings fork, wallet, DAO fork, registry; `just test-on-chain` green; formal properties for the forks (Lean-Blaster). |
| M2 | **Off-chain builders** | MeshJS builders deploy all four and drive one operator spend, against a local devnet. |
| M3 | **Preprod deploy** | All four live on preprod with real addresses recorded. |
| M4 | **The demo** | The §7 story runs end-to-end on preprod (yield → allowed rebalance → blocked over-cap → timelocked cap change). |

## 9. Demo script (the story for the judges)

1. Show the treasury **earning baseline staking yield** in the `smart_wallet`.
2. **"Rebalance 40 000 ADA to the approved DEX"** → succeeds instantly (under the cap, destination allow-listed).
3. **"Withdraw 100 000 ADA (over cap)"** and **"Send to an unapproved address"** → **blocked on-chain** by the wallet's restriction scripts.
4. **"Vote to raise the cap"** → the change **queues behind the mandatory timelock** before it can take effect; show a vote that **cannot be cancelled** inside the cutoff window.

## 10. Risks & open questions

- **Beta dependencies.** The library is unaudited ("ready-to-audit"). Pin `contracts-library-aiken` and `@contracts-library/meshjs` together (0.2.0).
- **`smart_wallet.admin` is a compile-time parameter** (immutable); a DAO-as-admin needs a spend/mint-capable admin script. Design around the v1 limit.
- **Per-asset caps are a fork**, not shipped — extra on-chain code to write and verify.
- **DeFi contract models** (can a script hold a position? which scripts are stable?) — the deciding constraint; see [`reports/cardano-defi.md`](reports/cardano-defi.md).
- **Registry settings instance must not be closable** (closing bricks forwarders) — fork away `Close`.
- **Formal scope**: prove the three forks (settings predicate, cancel deadline, per-asset cap) with Lean-Blaster against their compiled UPLC.
