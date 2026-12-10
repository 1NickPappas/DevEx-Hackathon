//// Smoke validator: imports DAO validation logic from `contracts-library-aiken`
//// and calls it. A thin wrapper, not a full DAO — the library's reference
//// validators (contracts-library/onchain/validators/dao/) show the full wiring,
//// and the behavior is specified in docs/dao/spec.md §3.d.
////
//// Proves the dependency is wired correctly: `aiken build` compiles the
//// library and this wrapper together.

use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/dao/stake/mint.{
  validate_close_position, validate_create_position,
}
use contracts_library/dao/types.{
  CloseStakePosition, CreatePosition, StakeTokenRedeemer,
}

/// A stake position minting policy that delegates to the library's mint
/// predicates. Its own hash is the stake NFT policy id.
validator dao_smoke(
  staked_token_policy: PolicyId,
  staked_token_name: AssetName,
) {
  mint(redeemer: StakeTokenRedeemer, own_policy: PolicyId, self: Transaction) {
    when redeemer is {
      CreatePosition { owner_utxo, out_idx } ->
        validate_create_position(
          staked_token_policy,
          staked_token_name,
          owner_utxo,
          own_policy,
          out_idx,
          self,
        )
      CloseStakePosition -> validate_close_position(own_policy, self)
    }
  }

  else(_) {
    fail
  }
}
