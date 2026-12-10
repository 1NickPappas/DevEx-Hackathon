//// Per-asset epoch spending-limit withdrawal script (Blueprint B).
////
//// Caps the wallet's cumulative outflow of one native asset, keyed on policy
//// id + asset name, to `max_spend` per fixed `interval`-millisecond period.
//// The logic lives in `treasury/asset_period_limit`; this is the thin
//// validator wrapper. See `openspec/changes/bounded-liquidity-dao`
//// (capability `bounded-treasury`).

use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal
use treasury/asset_period_limit_logic.{
  initial_state_valid, params_valid, validate_withdraw,
}

validator asset_period_limit(
  wallet: Credential,
  wallet_token_name: AssetName,
  interval: Int,
  policy: PolicyId,
  asset_name: AssetName,
  max_spend: Int,
) {
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    withdrawal.reference_publish(
      certificate,
      self,
      wallet,
      wallet_token_name,
      withdrawal.Spender,
      fn(d) { params_valid(interval, max_spend) && initial_state_valid(d) },
    )
  }

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    validate_withdraw(
      self,
      wallet,
      wallet_token_name,
      own_hash,
      interval,
      policy,
      asset_name,
      max_spend,
    )
  }

  else(_) {
    fail
  }
}
