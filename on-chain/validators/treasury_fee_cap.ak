//// Service-fee rate cap (Blueprint B) — a delegated wallet withdrawal script.
////
//// Stateless (`Data = 0`), like the library's `fee_cap`: it inspects the
//// transaction rather than carrying state. The beneficiary and the rate come
//// from the settings UTxO (governed + timelocked), so no redeploy is needed to
//// change a fee term. See `treasury/fee_cap` for the rule and
//// `openspec/changes/bounded-liquidity-dao` (capability `service-fees`).

use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal
use treasury/fee_cap.{fee_within_rate}

validator treasury_fee_cap(
  wallet: Credential,
  wallet_token_name: AssetName,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    withdrawal.reference_publish(
      certificate,
      self,
      wallet,
      wallet_token_name,
      withdrawal.Spender,
      fn(d) { withdrawal.stateless_data_valid(d) },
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
      fn(t) {
        fee_within_rate(
          t,
          wallet,
          wallet_token_name,
          settings_policy,
          settings_token_name,
        )
      },
    )
  }

  else(_) {
    fail
  }
}
