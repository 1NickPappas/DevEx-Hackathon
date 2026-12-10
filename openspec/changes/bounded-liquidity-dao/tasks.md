# Tasks

## 1. Fork the library contracts (on-chain)

- [x] 1.1 Fork `settings` with a `validate_datum` predicate rejecting a zero-second `apply_delay` and an unbounded spending cap; verify with `aiken check` unit tests (a valid datum accepted, both degenerate cases rejected)
- [x] 1.2 Fork the DAO vote validator with a configurable pre-deadline cancel cutoff; verify with unit tests (cancel before the cutoff accepted, inside rejected)
- [x] 1.3 Add a per-asset epoch spending-limit withdrawal script (forked from `lovelace_spending_period_limit_logic`) keyed on policy id + asset name; verify with unit tests (within cap accepted, over rejected)
- [x] 1.4 Add a minimal admin withdrawal script forwarding to the DAO's authorization; verify it authorizes only when the DAO approves and rejects otherwise
- [x] 1.5 Verify the forks compile and their tests pass together: `just test-on-chain` green

## 2. Assemble the treasury wallet and its bounds (wiring, not Aiken)

The stock restriction scripts ship **compiled** in `@contracts-library/meshjs` (`compiledCode`, unparameterized) with TypeScript builders, so nothing here is redeclared in Aiken: we deploy upstream's validators and declare only our four.

- [x] 2.1 Assemble the wallet and prove every bound on the Yaci devnet: stock `full_recipient_allow_list`, `asset_allow_list`, `lovelace_spending_period_limit` and `fee_cap` from the bundle, plus our `asset_period_limit` and `treasury_fee_cap`; each bound rejects an out-of-bounds spend, and an in-bounds spend is accepted. The spending bounds are per-instance **parameters** of the delegated scripts (a cap is fixed at deployment), so only the operator config and the fee terms are settings-resident — see `off-chain/scripts/treasury/assemble.ts`
- [x] 2.2 Make the deployed bounds resolve from the `settings` UTxO by reference input; verify a spend against a foreign settings UTxO is rejected
- [x] 2.3 Verify the treasury holds a mixed ADA + native-token bundle and a valid in-bounds spend passes end-to-end on the devnet
- [x] 2.4 Publish the restriction scripts as **reference scripts** so one wallet can carry every bound at once — done: `off-chain/scripts/treasury/assemble.ts` publishes all six bounds as reference-script UTxOs (15547 bytes in one deploy tx) and mints **one** wallet whose datum lists all six, mirroring the library's `walletSpendParts` with `{ reference: utxo, version, scriptHash }` sources plus explicit `referenceInput` parts (a reference witness is only *named*, never included). The all-bounds spend is **1473 bytes** against the ledger's 16384; the same spend inlined is **22884 bytes** and refused by the builder (`TX_TOO_LARGE`), a 93.5% saving. 12 assertions on that one wallet: an in-bounds spend accepted, one rejection per bound (each labelled with the bound that refused it), a cumulative-cap rejection, plus the M-of-N floor and foreign-settings cases. This is off-chain only — no Aiken change, so the Lean proofs are untouched

## 3. Governance wiring (on-chain)

- [x] 3.1 Wire the DAO with the settings instance as `propose_auth`/`apply_auth`; verify an unauthorized bounds change is rejected — done and verified on the devnet: `just -f off-chain/Justfile govern` runs the whole loop (16 checks, 0 failed, reproduced twice from different seeds) and every unauthorised variant is refused by the script that should refuse it — no winning poll and a wrong value by `treasury_bounds_effect.authorizes`, a foreign withdraw-0 and an early `Apply` by `treasury_settings` — each refusal hash-attributed to that script, with sizing/encoding/validity errors counted as failures rather than proofs. `propose_auth = Script(<effect hash>)` and, since 3.4, `apply_auth = Script(<treasury_apply hash>)` — neither moment depends on a key
- [x] 3.2 Implement the bounds-change effect script; verify a winning proposal queues the change and it applies only after the mandatory delay
- [x] 3.3 Verify the largest-commitment lock: committing to two live proposals locks the max, not the sum (unit test) — on a 100-token position locked 60 and 30 on two distinct live proposals, a withdrawal of 40 is accepted and 41 refused, which pins the frozen amount to exactly `100 - max(60, 30) = 40` (a summing rule would refuse the first, an ignores-locks rule would accept the second). The library proves the arithmetic (`dao/locks.test.ak`) and the enforcement (`dao/stake/stake.test.ak`), but nothing in our pipeline runs its suite, so `on-chain/lib/treasury/dao_stake_lock.test.ak` pins the discriminating cases through the compiled spend handler
- [x] 3.4 Replace `apply_auth = key(admin)` with a permissionless apply authorizer — done: `on-chain/lib/treasury/apply.ak` + `treasury_apply`, wired as `apply_auth = Script(<its hash>)` in `govern.ts`. One authorizer answers the two moments the library hands a single credential to: **creation** (exactly one output at `from_script(s)` carrying the one-shot token, minted `+1` here and held by no input - tied to the receiving output and ruling out a re-mint, because a launch has no settings UTxO to spend) and **apply** (a self-identified settings UTxO spent with an `Apply` redeemer). It re-checks neither the delay nor the value: `validate_apply` stays the single source of truth for *what* is allowed, this decides only *who may trigger*. Verified on the devnet: 12 new unit tests (72 checks, 0 errors), the launch succeeds with a script `apply_auth`, the early `Apply` is still refused by `validate_apply`, and the post-delay `Apply` is built and paid by a **non-admin** wallet whose transaction signers are `[owner]` with the admin absent. No key can stall or brick governance

## 4. Upgradeability registry and adapter (on-chain)

- [x] 4.1 Fork the settings instance to refuse `Close`, so the registry (and the bounds instance) can never be bricked; verify `Close` is refused.
- [x] 4.2 Implement the forced-forwarding liquidity adapter that delegates every purpose to the registry's active hash; verify an unregistered own-hash and an absent delegate are both rejected.
- [x] 4.3 Verify repointing the registry changes which delegate must run, without moving any UTxO (test).
- [ ] 4.4 Deploy a settings instance as the upgradeability registry (`Map<own_hash, delegate_hash>`), register the adapter's delegate, and verify the lookup resolves on the devnet.

## 5. Service fees and multi-tenant deployment (on-chain + off-chain)

- [x] 5.1 Add the service-fee rate cap (capability `service-fees`): for every asset the beneficiary receives, the amount must be at most `rate_bps` of that asset's net outflow, so no movement means no fee; verify within-rate accepted and over-rate, no-movement, zero-rate and unusable-rate rejected.
- [ ] 5.2 Wire the fee terms (rate, beneficiary) into the settings instance and register `treasury_fee_cap` as a wallet `Spender`; verify an unauthorized fee-term change is rejected.
- [x] 5.3 Build the fee-charge transaction against Yaci; verify the fee output is identifiable, an over-rate charge is rejected on-chain, and the rate is read from the settings UTxO alone (a reference input)
- [ ] 5.4 Make deployment multi-tenant: a per-client deploy script standing up settings + wallet + DAO + registry with per-instance parameters; verify two instances deploy independently against Yaci
- [ ] 5.5 Document the fee model and the multi-tenant deploy in `.agents/standards.md`; verify each documented command runs as written

## 6. Off-chain builders and runbook (MeshJS)

- [ ] 6.1 Build deploy transactions for all four contracts against a Yaci devnet; verify all four addresses are produced
- [ ] 6.2 Build the operator spend (deploy to the approved DEX order) and the governance round (propose → delay → apply); verify both against Yaci
- [ ] 6.3 Build the lending-leg deployment; verify it against Yaci
- [x] 6.4 Verify the blocked cases off-chain: over-cap, unapproved-recipient, non-allow-listed-asset, over-rate-fee and above-fee-cap spends each fail with the expected validator error (`just -f off-chain/Justfile treasury-assemble`)
- [ ] 6.5 Document the operator runbook (deploy, rebalance, govern) in `.agents/standards.md`; verify each documented command runs as written

## 7. DeFi integration on preprod

- [ ] 7.1 Obtain integrable contracts/addresses for the lending venue (FluidTokens target, falling back to any venue with published contracts); record the hashes
- [ ] 7.2 Deploy the four contracts to preprod and record the addresses in `docs/`; verify with a read-only query
- [ ] 7.3 Execute a DEX liquidity deployment (Minswap V2 order with our script as `success_receiver`); verify the LP-token UTxO lands at our script
- [ ] 7.4 Execute a lending deployment; verify the position UTxO returns to our script
- [ ] 7.5 Onboard one pilot treasury on preprod (deploy, fund, delegate stake, one governed rebalance); verify the fee charge is recorded and the demo script passes
- [ ] 7.6 Update `README.md` and `AGENTS.md` for the new components; verify all doc links resolve

## 8. Formal verification of the forks

- [x] 8.1 Prove the settings datum predicate (a valid datum accepted, zero/sub-floor `apply_delay` and an out-of-band fee rate rejected) with Lean-Blaster; `just verify` green — `Formal/Treasury/Settings/Datum.lean` proves `sane_datum_accepts`, `sub_floor_delay_rejects`, `zero_delay_rejects` and `out_of_band_rate_rejects` against the compiled `mint` handler, cross-checked with `aiken uplc eval`
- [x] 8.2 Prove the cancel-cutoff fork (before accepted, inside rejected); `just verify` green — `Formal/Treasury/VoteCancel/Cutoff.lean` proves `before_cutoff_accepts`, `inside_cutoff_rejects` and `at_the_boundary_rejects` against the compiled `spend` handler, cross-checked with `aiken uplc eval`
- [x] 8.3 Prove the per-asset cap fork (within accepted, over rejected); `just verify` green — `Formal/Treasury/AssetPeriodLimit/Cap.lean` proves `within_cap_accepts`, `over_cap_rejects` and `params_zero_interval_rejects` against the compiled `withdraw` handler, cross-checked with `aiken uplc eval`

- [ ] 8.4 Re-discharge the proofs after the batched Aiken changes. `min_apply_delay` moved `3_600_000` → `60_000` ms (a one-minute floor, chosen so the delayed-apply round is demonstrable on a devnet — production deployments should declare hours or days), and 8.1's `Formal/Treasury/Settings/Datum.lean` mirror was updated to match. The proof has **not** been re-run against it, so 8.1's green tick is for the old constant. `just -f formal-methods/Justfile verify` regenerates `Scripts/*.flat` from the current Aiken build and re-checks every theorem against the compiled bytecode; run it once the remaining on-chain work (5.2, 4.4) has landed, then re-tick 8.1-8.3. The scope also grows by the scripts added since: `treasury_apply` (a new authorizer, so it wants its own proof that the creation and apply branches are the only things it admits), and the settings instance again if 5.2 moves the fee terms

## 9. Integration checks

- [x] 9.1 Run the full pipeline on a clean checkout (`just build && just test`) and verify it is green — verified in a fresh `git clone` into an empty directory: `just build` green, then `just test` green (55 on-chain checks, off-chain unit tests + the devnet integration round-trip, and all 12 formal theorems re-discharged from scratch) in 442s. Most of that is compiling the Lean toolchain dependencies and re-running every SMT proof, since `.lake/`, `Scripts/` and `on-chain/artifacts/` are gitignored and carry no trusted cache
- [ ] 9.2 Run the demo script end-to-end on preprod: baseline yield visible, allowed rebalance succeeds, over-cap and unapproved spends blocked, timelocked cap change queued, fee charged

## Workflow follow-up

- Archive the change once the project's review requirements are satisfied.
- Verify the archived result folded into `openspec/specs/`.
