//// Treasury stake credential (Blueprint B).
////
//// This is the wallet's **script stake credential**: the treasury address is
//// `payment = Script(treasury_payment_hash), stake = Script(this_hash)`. It
//// answers reward withdrawals (permissionless harvest into the wallet) and
//// stake certificates (registration; delegation only through a DAO poll whose
//// winner is the fixed `delegation_effect`). See `treasury/stake` for the rules
//// and the trust chain.
////
//// The stake script's own hash is **not** a parameter. Both purposes hand the
//// validator its own credential — `account` on `withdraw`, the certificate's
//// `credential` on `publish` — and the ledger only dispatches this script for
//// its own credential. A parameter would be a second source of truth that a
//// mis-deployment could silently point at another reward account; taking it
//// from the ledger makes a mismatch impossible. The wallet's payment hash is a
//// parameter because no purpose exposes it.
////
//// See `openspec/changes/bounded-liquidity-dao` (capability
//// `bounded-treasury`).

use aiken/crypto.{ScriptHash}
use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use treasury/stake.{validate_certificate, validate_withdrawal}

validator treasury_stake(
  treasury_payment_hash: ScriptHash,
  wallet_token_name: AssetName,
  proposal_policy: PolicyId,
  delegation_effect: ScriptHash,
) {
  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(_) = account
    validate_withdrawal(treasury_payment_hash, wallet_token_name, account, self)
  }

  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    validate_certificate(proposal_policy, delegation_effect, certificate, self)
  }

  else(_) {
    fail
  }
}
