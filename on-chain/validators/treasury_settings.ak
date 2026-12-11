//// Treasury settings validator — Blueprint B's fork of the library `settings`
//// multivalidator.
////
//// Differences from the reference `settings`:
//// * the datum predicate is ours (`treasury/settings.validate_datum`): it
////   rejects a sub-floor `apply_delay` (so a timelock can never be removed)
////   and an out-of-band service-fee rate;
//// * the timelock applied to a proposal is the **current policy's**
////   `apply_delay`, so the community can change the delay over time while
////   `validate_datum` keeps it above `min_apply_delay`;
//// * `Close` is refused outright, so the instance can never be bricked
////   (`treasury/settings.validate_spend`).
////
//// See `openspec/changes/bounded-liquidity-dao` (capabilities
//// `bounded-treasury`, `dao-governance`).

use cardano/address.{Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use contracts_library/settings/reference
use contracts_library/settings/types.{
  MintRedeemer, SettingsDatum, SpendRedeemer,
}
use treasury/settings.{validate_datum, validate_spend}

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
    validate_spend(propose_auth, apply_auth, datum, redeemer, own_ref, self)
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
