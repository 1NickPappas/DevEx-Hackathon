//// Venue delegate (Blueprint B) — the liquidity adapter's registered logic.
////
//// The adapter (`treasury_liquidity_adapter`) is a forced forwarder: it admits
//// every purpose once the logic its registry maps to the adapter's own hash is
//// running, and it enforces nothing itself. This is that logic for the DeFi
//// path — the script the treasury's *positions* live under.
////
//// It validates every kind `delegated_to` reports (the other four are refused
//// outright) and applies one rule to the position UTxOs being spent
//// (`treasury/venue.validate_position_spend`): the transaction's outputs may
//// only go to the treasury's wallet, back to the adapter, or to an
//// allow-listed venue, and every adapter output stays labelled. A key address
//// is never a legal destination, so an operator cannot take custody of a
//// position, and an unapproved venue cannot receive one.
////
//// Repointing the adapter at a new delegate is a governed, timelocked registry
//// change; the positions themselves never move. See
//// `openspec/changes/bounded-liquidity-dao` (capability `liquidity-adapter`).

use aiken/crypto.{ScriptHash}
use cardano/address.{Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate, RegisterCredential, UnregisterCredential}
use cardano/transaction.{Transaction}
use contracts_library/upgradeability/delegate.{delegated_to}
use treasury/venue.{Venue, validate_position_spend}

validator treasury_venue_delegate(
  wallet: Credential,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  adapter: ScriptHash,
  venues: List<Venue>,
) {
  // A withdraw-0 script only runs once its credential is registered, so this
  // has to accept the registration certificate. Deregistration is accepted too:
  // nothing here depends on the credential staying registered, and refusing it
  // would leave a script nobody can ever remove.
  publish(_redeemer: Data, certificate: Certificate, _self: Transaction) {
    when certificate is {
      RegisterCredential { .. } -> True
      UnregisterCredential { .. } -> True
      _ -> False
    }
  }

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    let items = delegated_to(
      self,
      settings_policy,
      settings_token_name,
      account,
    )
    validate_position_spend(self, wallet, adapter, venues, items)
  }

  else(_) {
    fail
  }
}
