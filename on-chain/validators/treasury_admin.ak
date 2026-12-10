//// Treasury admin script (Blueprint B) — the wallet's `admin` credential.
////
//// `smart_wallet.admin` is a `Credential`, and a `Script` credential is
//// satisfied by the mere *presence* of a withdraw-0 (see
//// `contracts_library/authorization`). This script turns that presence into a
//// verdict: it approves only when the transaction closes exactly one poll
//// whose `EndProposal { winner }` declaration - already verified against the
//// tally by the pinned proposal validator - names this script. So closing or
//// reconfiguring the wallet needs a DAO decision, never a key.
////
//// `proposal_policy` (the proposal validator's own hash) is pinned at compile
//// time on purpose: deriving it from transaction data would let anyone forge
//// an approving poll.
////
//// See `openspec/changes/bounded-liquidity-dao` (design D11).

use cardano/address.{Credential, Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/dao/proposal/effect.{am_i_the_winner}

validator treasury_admin(proposal_policy: PolicyId) {
  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    am_i_the_winner(proposal_policy, own_hash, self)
  }

  else(_) {
    fail
  }
}
