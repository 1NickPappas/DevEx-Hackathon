//// Venue funding bound (Blueprint B) — a delegated wallet withdrawal script.
////
//// Stateless (`Data = 0`), like the library's `fee_cap`: it inspects the
//// transaction rather than carrying state. The allow-list is a deployment
//// parameter, so adding a pool or another protocol is a governed
//// `UpdatePermissions` on the wallet, never a migration of its UTxOs.
////
//// The rule is in `treasury/venue.validate_funding`: funding an allow-listed
//// venue MUST return that venue's position to the adapter, labelled. See
//// `openspec/changes/bounded-liquidity-dao` (capability `liquidity-adapter`).

use aiken/crypto.{ScriptHash}
use cardano/address.{Credential, Script}
use cardano/assets.{AssetName}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal
use treasury/venue.{Venue, validate_funding, venues_valid}

validator treasury_venue_bound(
  wallet: Credential,
  wallet_token_name: AssetName,
  adapter: ScriptHash,
  venues: List<Venue>,
) {
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    withdrawal.reference_publish(
      certificate,
      self,
      wallet,
      wallet_token_name,
      withdrawal.Spender,
      fn(d) {
        withdrawal.stateless_data_valid(d) && venues_valid(venues, adapter)
      },
    )
  }

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    withdrawal.reference_withdraw(
      self,
      wallet,
      wallet_token_name,
      own_hash,
      withdrawal.Spender,
      fn(t) { validate_funding(t, adapter, venues) },
    )
  }

  else(_) {
    fail
  }
}
