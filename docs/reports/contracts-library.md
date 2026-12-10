# ContractsLibrary (IOG) — what it offers, and what Blueprint B needs

> Source: [input-output-hk/contracts-library](https://github.com/input-output-hk/contracts-library) (Apache-2.0).
> Companion docs in this repo: [`../mvp.md`](../mvp.md), [`cardano-defi.md`](cardano-defi.md), [`safe.md`](safe.md), [`zodiac.md`](zodiac.md).

## 1. What it is

An **"OpenZeppelin-like" library of standardized, reusable smart contracts for Cardano** — a 100% open-source public good, with an initial focus on building blocks and DeFi primitives. It is at the **use-case level** (whole contracts), not the utility level (it builds on lower-level libraries like Vodka and Anastasia Labs' design-patterns rather than replacing them).

Every contract ships as **three decoupled parts**:

| Part | Location | Role |
|---|---|---|
| **On-chain** | `onchain/` — Aiken modules in the `contracts-library-aiken` package, plus thin reference validators | The **only** layer the ledger enforces; the only layer that carries security. |
| **Off-chain** | `offchain/meshjs` (and `tx3`) | The primary developer-facing API: a transaction builder per action. |
| **Spec** | `docs/<contract>/spec.md` | Implementation-independent behaviour (state machine, invariants, threat model) — the source of truth. |

**Maturity.** Contracts reach **Ready-to-audit** and ship in the **dev/preview channel**; promotion to **stable** requires an audit *or* formal verification. So everything here is **beta, unaudited** — treat it as a vetted-by-design reference, not an audited dependency. Distribution is a **single library-wide semver**: on-chain via the Aiken package `contracts-library-aiken`, off-chain via `@contracts-library/meshjs` (npm) — pin both together (we use **0.2.0**).

## 2. The composability rule (why the pieces snap together)

Cardano validators are predicates over a **whole transaction**. The library's central rule ([`ARCHITECTURE.md`](https://github.com/input-output-hk/contracts-library/blob/main/docs/ARCHITECTURE.md) §1.1): a validator may assert only about **its own** UTxOs, the authorization of the action on them, the validity range, related UTxOs/tokens, and the minimum value flowing — and **must not** assert global facts (total input/output counts, total value, the exact signatory set, unrelated UTxOs). That is what lets a DAO, a settings instance, a smart wallet and an upgradeability forwarder share one transaction without conflicting.

**Pluggable authorization** (experimental, `ARCHITECTURE.md` §3): a contract states *that* an action needs authorization by holding a `Credential`, not *how* it is decided. A `VerificationKey` credential is satisfied by a signature; a `Script` credential is satisfied by **invoking that script** (the **withdraw-0** convention — a zero-ada reward withdrawal that forces the script to run and approve). So the same contract composes with a key, a multisig, a DAO, a smart wallet, or a scheme that does not exist yet. This is the hinge of Blueprint B: **the DAO authorizes settings changes; the smart wallet's operators are a script that runs and approves.**

## 3. Catalog

| Contract | On-chain lib | What it is |
|---|---|---|
| **Linear vesting** | `contracts_library/vesting/` | A linear vesting schedule (lock, partial/full claim, cancel). |
| **DAO** | `contracts_library/dao/` | Token governance: `stake` positions, `proposal` lifecycle, `vote` artifacts, per-option `effect` scripts. |
| **Settings** | `contracts_library/settings/` | One NFT-guarded UTxO holding another protocol's settings; propose → `apply_delay` timelock → apply. |
| **Smart wallet** | `contracts_library/smart_wallet/` | Funds behind a configurable set of spending restrictions: M-of-N floor + pluggable delegated withdraw-0 scripts. |
| **Event-triggered assets** | `contracts_library/event_triggered/` | Tokenized bond: issuer-triggered coupon/principal payouts. |
| **Upgradeability** | `contracts_library/upgradeability/` | Two eUTxO-native upgrade paths: **forced beacon indirection** (a registry maps a stable hash → active logic) and **opt-in migration**. |
| Escrow, AMM, CIP-68, prediction markets, order-book swaps, … | — | Triaged in the PRD catalog ([issue #16](https://github.com/input-output-hk/contracts-library/issues/16)); not shipped yet. |

## 4. The four contracts Blueprint B composes

### 4.1 `settings` — the community's "bounds"

State is a **single NFT-guarded UTxO**; its inline datum is `{ current, next, next_apply }`. Three roles: **applier** (`apply_auth`), **proposer** (`propose_auth`), **consumer** (reads `current` via a reference input). The change mechanism is a **propose / delayed-apply split**: the proposer can only write a pending `(next, next_apply)` with `next_apply ≥ propose_upper_bound + apply_delay`; only the applier can commit it, and only once `now ≥ next_apply`.

- **Admissible values are delegated to a `validate_datum` hook** (a `Data → Bool` predicate baked into the script hash). The reference `settings` validator accepts anything (`True`); `settings_typed` accepts `Constr(0, [_])`. **This is the fork point for our custom rules** (§6).
- `apply_delay` is the **mandatory timelock**; it is part of the script hash, so it is visible to all. The reference validator does *not* constrain it (a negative delay would admit immediate applies).
- Launch picks the staking credential; every continuation must reproduce the address exactly. Closing burns the one-shot NFT and is **irreversible** — a production registry must forbid `Close` or fork it away.

### 4.2 `smart_wallet` — the bounded treasury

A **multivalidator**: a one-shot minting policy (the wallet NFT) plus a spending script. The wallet is a **single UTxO** carrying an inline datum with two maps:

| Field | Type | Meaning |
|---|---|---|
| `spenders` | `Pairs<ScriptHash, Data>` | Delegated withdraw-0 scripts that **must run and approve on every `Spend`** (the outflow restrictions). The `Data` is each script's own state. |
| `depositors` | `Pairs<ScriptHash, Data>` | Delegated scripts that must approve every `Deposit` (asset/address allow-lists). |

A **`Spend`** requires **both**: the base **M-of-N floor** (members/threshold read from an *external settings UTxO*, so they can change without redeploying) **and** every `spenders` script. `UpdatePermissions` (admin) rewrites the maps; `Deposit` adds funds (superset value); `Close` (admin) burns the NFT. Spend continuations must keep the NFT, keep the `depositors` map, keep the `spenders` key set, and carry a **subset** of the input value.

Two known v1 limits matter for us: `admin` is a compile-time parameter (immutable without redeployment), and a delegated script is the sole authority over its own `Data` (it can bloat its entry). Both are flagged upstream as future changes.

### 4.3 `dao` — governance

Three cooperating validators, each a single-NFT-threaded UTxO type, plus user-supplied per-option **effect** scripts:

- **`stake`** — a stake position holds a holder's governance tokens and the **locks** that freeze them while a proposal is live.
- **`proposal`** — carries a proposal through **Draft → Voting → Tally → closed**.
- **`vote`** — one holder's vote on one proposal; destroyed at tally.
- **effect scripts** — the winning option runs as a withdraw-0 script that must prove its own victory.

Governance parameters (`thresholds`, `timings`, sibling hashes) are **not compiled in** — they are read at runtime from a **settings UTxO**, so the DAO's parameters are themselves governed. Notable design choices:

- **Double-vote prevention freezes `max`, not sum.** A position with `N` tokens can back several concurrent proposals, each freezing `N`; the frozen amount is the **maximum** committed stake across live locks, not the total. (The blueprint leans on this: one holder can vote on many proposals without splitting tokens.)
- **Locks** are `{ proposal_id, unlock_time, stake }`; expired locks are pruned on deposit/withdraw/close.
- **Pluggable `Credential`** for `owner` / `delegatee`: keys, multisigs, DAOs or smart wallets can hold and vote positions.
- Spec-listed limitation: **vote cancellation has no deadline** — the fork point for our anti-griefing rule (§6).

### 4.4 `upgradeability` — repoint without moving funds

Two eUTxO-native upgrade paths, both built on a **settings instance holding a registry** `Map<ScriptHash, ScriptHash>` (key = the immutable hash a user interacts with; value = the script that must run):

- **Forced (beacon indirection)** — a thin **forwarder** validator delegates every script purpose to the registered logic; repointing is a **governed, timelocked registry change** (`Propose`/`Apply` + `apply_delay`) and **no funds move**. This is the right tool for **shared state** (a treasury, a pool).
- **Opt-in (migration)** — V1 forwards only its `Upgrade` path; each user moves *their own* UTxO to V2 with native consent.

Caveats: the registry lives in a settings UTxO, so **closing it permanently bricks** every forwarder — a production registry must live in a settings fork without `Close`; and a forced repoint trusts the newly registered logic.

## 5. The `smart_wallet` restriction scripts (the "bounds" building blocks)

These are the ready-made delegated withdraw-0 scripts — the exact guardrails Blueprint B's community votes into place. Source: `contracts_library/smart_wallet/withdrawal_scripts/`.

| Script | Enforces | Blueprint B use |
|---|---|---|
| `payment_staking_allow_list` / `_deny_list` | Payout payment **and** staking credentials ∈/∉ a list | Allow-list of approved DEX/lending **script** credentials |
| `full_recipient_allow_list` / `_deny_list` | **Full** recipient addresses (payment + stake); exempts wallet-continuation outputs; rejects value leaving outside `outputs` (via `hidden_outflow_logic`) | Strict destination allow-list |
| `asset_allow_list` / `_deposit_allow_list`, `_deny_list` / `_deposit_deny_list` | Which **asset classes** (policy, name) may move in/out | Multi-token policy: which assets the treasury may hold/move |
| `lovelace_spending_limit` | Net **lovelace** outflow ≤ a fixed compile-time `bound` | Simple absolute cap |
| `lovelace_spending_period_limit` | **Stateful**: ≤ `max_spend` lovelace per `interval` ms, anchored to fixed period buckets | **Epoch spending cap** (e.g. 50 000 ADA / 5 days) |
| `spending_window` | **Stateful**: ≤ one spend per `window` ms | Rate limit / cooldown |
| `fee_cap` | Caps the transaction **fee** (the one outflow no output receives) | Closes the "burn ADA via fees" hole |
| `recipient_datum_check` | Constrains the **datum** at known script recipients (so funds aren't locked under an unacceptable datum) | Ensure liquidity goes to the DEX script with the *right* datum |

> Note: the period/spending limits are **lovelace-only**. A **per-asset** epoch cap needs a custom stateful script forked from `lovelace_spending_period_limit_logic` (§6.3).

## 6. Mapping Blueprint B → the library

| Blueprint B piece | Library contract(s) | How |
|---|---|---|
| Community owns the money; sets the safety rules | `settings` (+ `dao`) | Bounds (allow-list, epoch cap, timelock) live in the Settings UTxO; `propose_auth`/`apply_auth` = the DAO |
| Bounded treasury (no custody risk) | `smart_wallet` | Treasury funds sit in the wallet UTxO; the M-of-N floor + `spenders` scripts are the bounds |
| Operators (committee/bot) rebalance day-to-day | `smart_wallet` `spenders` + settings `members` | Operators are the floor signers + the delegated restriction scripts; they can only do what the scripts permit |
| Community votes on policy | `dao` | Stake → propose → cosign → vote → effect; thresholds/timings read from settings |
| Mandatory timelock | `settings.apply_delay` | Any cap/allow-list change queues behind it |
| Repoint the liquidity adapter to a new DEX version | `upgradeability` (forced) | Registry maps the adapter's stable hash → active logic; repoint is a governed, timelocked change; **no treasury migration** |
| Pluggable roles (owner/delegatee/admin/auth) | `authorization` (experimental) | Every role is a `Credential` |
| Multi-token treasury | `smart_wallet` + `asset_allow_list` | One wallet UTxO holds ADA + native tokens; asset lists gate movement |
| (optional) team/investor lockups | `vesting` (linear) | Lock treasury allocations on a schedule |

### 6.1 Fork #1 — custom `settings.validate_datum` (reject 0-delay / unlimited caps)

The reference `settings` accepts any value. We fork it like `settings_typed`: write our own `validate_datum(data: Data) -> Bool` that decodes the DAO's settings record and **rejects** `apply_delay == 0` (and any delay below a floor) and rejects a cap that is `None`/"unlimited". The predicate is a function baked into the script hash, so each choice yields a distinct hash — deploy our own `settings` instance with it. *Reusable pattern:* `contracts_library/settings/typed.ak`.

### 6.2 Fork #2 — a vote-cancellation deadline in `dao`

The DAO spec's **`Cancel`** (vote) has **no deadline**, so a voter can cancel at the last second to flip a close decision. Our fork adds a **pre-deadline vote lock**: `Cancel` is rejected once `now > voting_end − cutoff` (a cutoff window), so votes cannot be withdrawn near the close. This is a fork of the vote validator's cancel branch — the rest of the DAO is used as-is. *(This is exactly the "fork dao's cancellation logic" rule in the blueprint.)*

### 6.3 Fork #3 (multi-token) — a per-asset epoch cap

`lovelace_spending_period_limit` caps **ADA** only. To cap a **token** (e.g. USDCx) per epoch, fork that stateful script to track per-asset spend in the wallet datum's `spenders` entry — same period-bucket pattern, keyed by `(policy, name)`.

## 7. What we must use vs. what we may add

- **Must use (MVP):** `settings`, `smart_wallet` (+ restriction scripts), `dao`, `upgradeability` (registry/forwarder). These four are the blueprint's spine.
- **Fork (MVP):** `settings.validate_datum`, `dao` cancel deadline, (multi-token) per-asset epoch cap.
- **Optional / later:** `vesting` (lockups), `authorization` (already pervasive via `Credential`), event-triggered assets, and the DeFi adapter scripts (see [`cardano-defi.md`](cardano-defi.md)).

## 8. Risks & open questions

- **Beta, unaudited.** Everything is "ready-to-audit", not audited. Pin exact versions; treat as vetted-by-design.
- **`smart_wallet.admin` is immutable** (a compile-time param) and a **delegated script can bloat its own `Data`** — both flagged upstream as future changes; design around them (e.g. an admin that is a script/DAO requires a spend/mint-capable admin script).
- **Closing a settings instance is irreversible** — a registry settings instance must not be closable (fork away `Close`).
- **Composability assumptions** hold only if our own additions follow `ARCHITECTURE.md` §1.1 (no global-shape assertions) — relevant for the forks and the DeFi adapter.
- **Off-chain parity.** The MeshJS builders are the reference API; the DAO's off-chain coverage is what we extend for the adapter.
