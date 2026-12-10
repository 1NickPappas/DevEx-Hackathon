//// Treasury settings validator — Blueprint B's fork of the library `settings`
//// multivalidator.
////
//// Differences from the reference `settings`:
////   * the datum predicate is ours (`treasury/settings.validate_datum`): it
////     rejects a zero-second apply delay and an unbounded spending cap;
////   * the timelock applied to a proposal is the **current policy's**
////     `apply_delay`, so the community can change the delay over time while
////     the predicate keeps every committed value above `min_apply_delay`.
////
//// See `openspec/changes/bounded-liquidity-dao` (capability `bounded-treasury`).

use cardano/address.{Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use contracts_library/settings/reference
use contracts_library/settings/types.{
  MintRedeemer, SettingsDatum, SpendRedeemer,
}
use treasury/settings.{TreasurySettings, min_apply_delay, validate_datum}

validator treasury_settings(
  seed_utxo: OutputReference,
  propose_auth: Credential,
  apply_auth: Credential,
  settings_token_name: AssetName,
) {
  spend(
    datum: Option<SettingsDatum>,
    redeemer: SpendRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    reference.reference_spend(
      propose_auth,
      apply_auth,
      current_delay(datum),
      datum,
      redeemer,
      own_ref,
      self,
      validate_datum,
    )
  }

  mint(redeemer: MintRedeemer, own_policy: PolicyId, self: Transaction) {
    reference.reference_mint(
      seed_utxo,
      apply_auth,
      settings_token_name,
      redeemer,
      own_policy,
      self,
      validate_datum,
    )
  }

  else(_) {
    fail
  }
}

/// The timelock the *current* policy declares. `validate_datum` bounds it below
/// by `min_apply_delay` at mint and at every apply, so a value below the floor
/// here is corruption, not an attack — fail loudly rather than propose early.
fn current_delay(datum: Option<SettingsDatum>) -> Int {
  expect Some(SettingsDatum { current, .. }) = datum
  expect settings: TreasurySettings = current
  expect settings.apply_delay >= min_apply_delay
  settings.apply_delay
}
