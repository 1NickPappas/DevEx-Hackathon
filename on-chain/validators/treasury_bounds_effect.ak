//// Bounds-change effect script (Blueprint B) — a DAO poll candidate.
////
//// Deploy one instance per proposed bounds value, with `expected` pinned to
//// that value, and list its hash in the proposal's `results`. The poll then
//// executes only that exact change, through the settings contract's
//// delayed-apply `Propose`. See `treasury/bounds_effect` for the logic and
//// `openspec/changes/bounded-liquidity-dao` (capability `dao-governance`).
////
//// Note: the settings instance is **not** a parameter. Its hash depends on this
//// script's hash (the instance pins `propose_auth = Script(own_hash)`), so
//// naming it here would close a hash cycle with no fixed point to deploy. The
//// logic identifies the settings UTxO among the transaction's inputs instead.

use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use treasury/bounds_effect.{authorizes}

validator treasury_bounds_effect(
  proposal_policy: PolicyId,
  settings_token_name: AssetName,
  expected: Data,
) {
  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    authorizes(proposal_policy, own_hash, settings_token_name, expected, self)
  }

  else(_) {
    fail
  }
}
