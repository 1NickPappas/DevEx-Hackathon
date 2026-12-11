# IMPROVE_TESTS.md — Aiken test coverage: findings and plan

Scope: the on-chain (`on-chain/**`) Aiken tests. Where a property is covered by one of the
other two evidence layers, that is said explicitly, because "covered elsewhere" is not the
same as "covered here":

- **devnet flows** — `off-chain/tests/treasury/*.test.ts`, 82 named tests, running the
  *compiled* validators on a real chain with real fees and UTxOs;
- **Lean proofs** — `formal-methods/Formal/**`, running the compiled *handlers* on concrete
  `ScriptContext` fixtures through Blaster.

`cd on-chain && aiken check` → **78 checks, 0 errors, 0 warnings** across 10 files.

## 1. Where we are

| module (the logic) | tests | style today | Lean proof |
|---|---|---|---|
| `adapter.ak` — forced forwarder | 8 | **scenario** (full tx fixtures) | ✅ `LiquidityAdapter` (21) |
| `admin.ak` — DAO-approved admin act | 3 | **scenario** | ✅ `Admin` (12) |
| `apply.ak` — the `apply_auth` cast | 12 | **scenario** | ✅ `Apply` (14) |
| `asset_period_limit_logic.ak` — epoch cap | 13 | pure state machine + the slot edge | ✅ `AssetPeriodLimit/Cap` (3) |
| `bounds_effect.ak` — DAO-pinned value | 9 | **scenario** | ✅ `BoundsEffect` (16) |
| `dao_stake_lock` — the library's commitment rule | 5 | **scenario** | — (the library's rule, not ours) |
| `fee_cap.ak` — service-fee rate | 12 | pure asset math | ✅ `FeeCap` (20) |
| `registry_settings.ak` — **our fork** | 17 | **scenario** (spend path + predicate on a continuation) | ✅ `Registry` (9) |
| `settings.ak` — **our fork** | 14 | **scenario** (spend path + predicate on a continuation) | ✅ `Settings` (4) |
| `vote_cancel.ak` — **our fork** | 6 | **scenario** | ✅ `VoteCancel/Cutoff` (3) |

Every module is now scenario-level where a scenario is possible at this layer, and all eight
validators we wrote have their compiled handler proven (102 theorems Valid). One sharpening
worth knowing: `fee_cap.test.ak`'s fixture uses `spenders: []`, so it exercises
`fee_within_rate` but would **fail the compiled handler**, which additionally requires
`role_stateless_unchanged` (the wallet's input *and* output datums listing the script with
`Data 0`). The devnet flows provide that registration and the proof pins it
(`wallet_output_without_own_entry_rejected`), so the unit file must not be read as "the fee
cap works end to end".

**Every module has a test file. The gap is depth, not breadth.** Two shapes of depth are
missing, and both are on the two modules that carry our own forks:

1. **the forks' spend paths are only unit-tested.** `settings` and `registry_settings` assert
   their *datum predicate* thoroughly, and their `Close` refusal against
   `cardano/transaction.placeholder` — an empty transaction. The paths that actually run on
   chain (`Propose` queued behind the timelock, `Apply` after it, the predicate firing on a
   *continuation* rather than on a hand-built value) are proven only off-chain, by `govern`
   and `registry`.
2. **our deltas are the least scenario-tested code we own.** The delay living in the datum
   (`settings`) versus in a deployment parameter (`registry_settings`) is a design decision we
   made, and nothing at the Aiken layer runs it end-to-end.

The wrapper layer — parameter order, purpose dispatch, `else(_) { fail }` — cannot be called
from an `aiken check` test at all (validators are not callable from tests). It is covered by
the Lean proofs where they exist and by the devnet flows everywhere; that is deliberate and
not worth a new toolchain.

## 2. What was missing, and what closed it

**Status: all four batches landed, 78 → 99 checks.** What remains uncovered at this layer is
the wrapper layer (Lean plus the devnet flows, §1) and the two off-chain flows named in §4.

### Batch 1 — the forks' spend paths (our deltas, no coverage today)

`settings.test.ak`:
- `propose_queues_behind_the_datum_delay` — a real settings UTxO and continuation; the queued
  `next` is visible and `current` is untouched. Proves the fork reads the delay from the
  **datum**, which is the fork's whole reason to exist.
- `apply_before_the_delay_is_refused` / `apply_after_the_delay_is_accepted` — the timelock in a
  real context, not as a pure comparison.
- `close_is_refused_in_a_live_context` — replace the `placeholder` version so the refusal is
  attributed to the `Close` branch with a settings input actually being spent.
- **cheats:** `a_propose_installing_a_zero_delay_datum_is_refused` and
  `a_propose_installing_an_over_rate_fee_datum_is_refused` — the predicate firing on a
  *continuation*, which is what stops a governed change from making the policy degenerate.

`registry_settings.test.ak`:
- `propose_queues_behind_the_deployment_parameter` — the mirror image: the delay is a
  parameter, so this proves a governed `Apply` can never shorten it.
- `apply_before_the_parameter_delay_is_refused` / `apply_after_it_is_accepted`.
- `close_is_refused_in_a_live_context`.
- **cheats:** `a_propose_installing_a_non_map_next_is_refused`,
  `a_propose_installing_a_map_with_a_short_key_is_refused`,
  `a_map_naming_a_non_28_byte_delegate_cannot_be_installed` — the predicate as a *gate on
  governance*, not as a pure function.

### Batch 2 — the pitch's headline rule

`dao_stake_lock.test.ak` has two tests for the rule our business case leans on hardest
("voters can vote on multiple proposals without splitting their tokens"):
- `two_polls_can_be_voted_with_the_same_stake`;
- `a_second_vote_does_not_consume_the_first_commitment`;
- `a_withdrawal_within_the_largest_commitment_but_above_the_sum_is_accepted`;
- `the_sum_of_commitments_would_have_refused_it` (the counterfactual, stated as a refusal).

### Batch 3 — characterizations: what our rules do **not** cover

These are cheat-shaped tests whose value is documenting a boundary honestly:
- `the_forwarder_admits_a_spend_when_the_registered_delegate_runs_even_if_that_delegate_validates_nothing`
  — the library's documented caveat, and the reason registering a delegate is a governance act;
- `a_second_registry_instance_mapping_the_adapter_does_not_govern_it` — the adapter is pinned
  to one registry policy, so a decoy instance is ignored;
- `an_adapter_registered_for_itself_forwards_to_itself` — our header says "never register the
  adapter for itself"; this says what happens if someone does;
- `a_fee_to_a_third_party_is_not_the_beneficiarys_fee` — the fee cap bounds what the *named*
  beneficiary receives; a payment elsewhere is an ordinary outflow, constrained by the
  allow-list and the epoch caps instead.

### Batch 4 — scenario depth where the logic is pure today

- `asset_period_limit`: a spend at the exact period boundary rolls over (the pure tests cover
  the arithmetic; this covers the slot edge), and a spend whose continuation presents a stale
  period state is refused.
- `vote_cancel`: the boundary pair — one slot before the cutoff accepted, at the cutoff
  refused — asserted against a live poll rather than a hand-built timestamp.

## 3. How to add them

The idiom is already in this repo: `bounds_effect.test.ak` (258 lines) and `apply.test.ak`
(243) build **full transaction fixtures** — inputs carrying inline datums, outputs at script
addresses, the redeemer, the signatories — and call the same library function the validator
calls. Copy that shape; do not add new dependencies.

For the propose/apply fixtures specifically, the vendored library's own
`lib/contracts_library/settings/settings.test.ak` builds exactly those transactions. Adapt
from it rather than inventing them.

Rules that keep these tests worth having:
- a refusal is asserted as a refusal (`test ... fail`, or an explicit `!`), never as "it did
  not throw";
- a scenario test must move real state (an input spent, a continuation written) — if it only
  compares values, it belongs in the pure batch;
- no test may be weakened or dropped to make `aiken check` green. A refusal that cannot be
  produced is a finding, not a nuisance;
- **every new assertion is checked by mutation**: copy the project, make the logic violate the
  property, and confirm the test flips. Batch 4's control run shows why — a plausible-looking
  test that survives a wrong implementation is worse than no test — and the same method tells
  you when an existing anchor already pins a case, so the duplicate is not added.

## 4. Non-goals

- Re-testing the library's own rules (propose/apply mechanics, the DAO's tally, the
  `smart_wallet`'s allow-list). We test *our deltas* against them, not them.
- The off-chain/vitest layer: it has its own audit — scenario grouping, and the two missing
  end-to-end flows (the vote-cancel cutoff on-chain, and staking delegation).
- The wrapper layer: covered by Lean plus the devnet flows, as above.
