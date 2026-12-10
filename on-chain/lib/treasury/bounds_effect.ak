//// Treasury bounds-change effect logic (Blueprint B).
////
//// A DAO proposal whose `results` names the effect script may write new bounds
//// into the settings UTxO — but only through the settings contract's
//// delayed-apply `Propose`, so the change always queues behind the mandatory
//// timelock. Two things must hold:
////
////  1. the DAO closed exactly one poll naming this script the winner
////     (`am_i_the_winner`), and
////  2. the transaction's settings continuation carries exactly the value this
////     script instance was pinned to at deployment (`expected`), so the poll is
////     bound to the value the community actually voted for — not merely to
////     "some bounds change".
////
//// The settings instance must pin `propose_auth = Script(this_hash)`: the
//// script's withdraw-0 is what satisfies `is_authorized` for the `Propose`.
//// See `openspec/changes/bounded-liquidity-dao` (capability `dao-governance`).

use aiken/collection/list
use aiken/crypto.{ScriptHash}
use cardano/address.{from_script}
use cardano/assets.{AssetName, PolicyId, has_nft_strict}
use cardano/transaction.{InlineDatum, Transaction}
use contracts_library/dao/proposal/effect.{am_i_the_winner}
use contracts_library/settings/types.{SettingsDatum}

/// Whether this transaction is a DAO-authorized bounds change carrying exactly
/// the pinned value.
///
/// > [!WARNING]
/// > Fails the transaction unless the transaction closes a poll naming
/// > `own_hash` and has **exactly one** NFT-bearing settings continuation whose
/// > inline `SettingsDatum.next` equals `Some(expected)`.
pub fn authorizes(
  proposal_policy: PolicyId,
  own_hash: ScriptHash,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  expected: Data,
  self: Transaction,
) -> Bool {
  and {
    am_i_the_winner(proposal_policy, own_hash, self),
    proposes_expected(self, settings_policy, settings_token_name, expected),
  }
}

/// Exactly one settings continuation, and it carries `expected` as its `next`.
///
/// Requiring **exactly one** NFT-bearing output at the settings address rules
/// out a decoy: a second output carrying the expected value while the real
/// `Propose` writes something else would otherwise satisfy the check.
fn proposes_expected(
  self: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  expected: Data,
) -> Bool {
  let settings_addr = from_script(settings_policy)
  let continuations = list.filter(
    self.outputs,
    fn(output) {
      output.address == settings_addr
        && has_nft_strict(output.value, settings_policy, settings_token_name)
    },
  )
  expect [continuation] = continuations
  expect InlineDatum(continuation_data) = continuation.datum
  expect settings: SettingsDatum = continuation_data
  settings.next == Some(expected)
}
