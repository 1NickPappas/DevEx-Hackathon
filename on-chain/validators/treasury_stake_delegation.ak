//// DAO-authorised stake-delegation effect (Blueprint B) — a poll candidate.
////
//// Deploy once, list its hash as option 0 of a delegation poll's `results`, and
//// put the target pool at option 1. The effect only runs when the poll names it
//// the winner; it then requires the poll to carry the `[effect, pool]`
//// commitment. The delegation certificate itself is checked by the stake
//// credential's `publish` handler, which names this fixed hash. See
//// `treasury/stake_delegation` for the logic, the hash-cycle reason this script
//// takes no stake hash, and `openspec/changes/bounded-liquidity-dao`
//// (capability `bounded-treasury`).

use cardano/address.{Credential, Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{Transaction}
use treasury/stake_delegation.{authorizes}

validator treasury_stake_delegation(proposal_policy: PolicyId) {
  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    authorizes(proposal_policy, own_hash, self)
  }

  else(_) {
    fail
  }
}
