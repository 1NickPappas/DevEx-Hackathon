//// The DAO directory entry policy. Thin wrapper - see `treasury/index` for the
//// mint rules, and for the trust model a client must apply to what it reads.
////
//// Parameterless on purpose. Every other validator here takes parameters, which
//// is exactly why a client cannot enumerate a DAO: the hash changes per
//// deployment. This one hash never changes, so it is the single thing a client
//// hard-codes and the single address it queries.
////
//// `spend` fails deliberately. An entry is a statement about a deployment that
//// already happened, and a client reading one must be able to rely on it not
//// having been quietly replaced. An unspendable UTxO is how that is expressed
//// on-chain; the cost is the min-UTxO each entry carries (~2 ADA per DAO), and
//// it is intentional.

use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use treasury/index.{validate_mint}

validator treasury_index {
  mint(_redeemer: Data, policy: PolicyId, self: Transaction) {
    validate_mint(policy, self)
  }

  spend(
    _datum: Option<Data>,
    _redeemer: Data,
    _own_ref: OutputReference,
    _self: Transaction,
  ) {
    fail
  }

  else(_) {
    fail
  }
}
