//// Registry settings validator — Blueprint B's fork of the library `settings`
//// multivalidator, hosting the upgradeability registry.
////
//// The registry's `current` value is a map from a protocol validator's own
//// script hash to the hash of its currently-active delegate
//// (`contracts_library/upgradeability/registry.Registry`). That value has
//// nowhere to carry a governed `apply_delay`, so the timelock is a deployment
//// parameter here and its floor is enforced at mint.
////
//// The fork exists for the datum predicate: on the library validator the
//// predicate is a stub, so a governed change could queue a value no forwarder
//// can decode, and every spend through that forwarder would fail from then on.
//// See `on-chain/lib/treasury/registry_settings.ak`.
////
//// See `openspec/changes/bounded-liquidity-dao` (capability
//// `upgradeability`).

use cardano/address.{Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use contracts_library/settings/reference
use contracts_library/settings/types.{
  MintRedeemer, SettingsDatum, SpendRedeemer,
}
use treasury/registry_settings.{
  validate_datum, validate_deployment, validate_spend,
}

validator treasury_registry_settings(
  seed_utxo: OutputReference,
  propose_auth: Credential,
  apply_auth: Credential,
  apply_delay: Int,
  settings_token_name: AssetName,
) {
  spend(
    datum: Option<SettingsDatum>,
    redeemer: SpendRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    validate_spend(
      propose_auth,
      apply_auth,
      apply_delay,
      datum,
      redeemer,
      own_ref,
      self,
    )
  }

  mint(redeemer: MintRedeemer, own_policy: PolicyId, self: Transaction) {
    and {
      validate_deployment(apply_delay),
      reference.reference_mint(
        seed_utxo,
        apply_auth,
        settings_token_name,
        redeemer,
        own_policy,
        self,
        validate_datum,
      ),
    }
  }

  else(_) {
    fail
  }
}
