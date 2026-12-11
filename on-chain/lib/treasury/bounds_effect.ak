//// Treasury bounds-change effect logic (Blueprint B).
////
//// A DAO proposal whose `results` names the effect script may write new bounds
//// into a settings UTxO — but only through the settings contract's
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
////
//// > [!IMPORTANT]
//// > The settings instance is found **at run time**, never pinned at compile
//// > time. Pinning it closes an unsatisfiable hash cycle: the settings
//// > instance's hash depends on its `propose_auth = Script(this_hash)`, while
//// > this script's hash would depend on the settings instance's hash — `s ← e
//// > ← s`, which has no deployable fixed point. Instead the effect
//// > self-identifies the settings UTxO among its own inputs: a UTxO whose
//// > *payment credential* is a script hash `s` and whose value carries a
//// > one-shot token minted under that **same** policy `s`. A settings instance
//// > mints its NFT under its own hash, so that pair names it without naming it
//// > here. The `expect` below therefore also fails whenever the transaction
//// > changes no settings UTxO at all.
////
//// The three things that must line up for the pair to be found: the settings
//// UTxO is **spent** by the same transaction (the `Propose` does that), it
//// carries the NFT under its own policy, and it sits at a **script** address.

use aiken/collection/list
use aiken/crypto.{ScriptHash}
use cardano/address.{Script, VerificationKey, from_script}
use cardano/assets.{AssetName, PolicyId, has_nft_strict}
use cardano/transaction.{InlineDatum, Input, Transaction}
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
  settings_token_name: AssetName,
  expected: Data,
  self: Transaction,
) -> Bool {
  and {
    am_i_the_winner(proposal_policy, own_hash, self),
    proposes_expected(self, settings_token_name, expected),
  }
}

/// `Some(hash)` when `input` is a settings UTxO: an output at a script address
/// whose value carries a one-shot token minted under that same script hash.
///
/// Both halves are needed. The credential alone would match any script input;
/// the token alone would match any UTxO that happens to hold the settings NFT.
fn settings_utxo(
  input: Input,
  settings_token_name: AssetName,
) -> Option<PolicyId> {
  when input.output.address.payment_credential is {
    Script(s) ->
      if has_nft_strict(input.output.value, s, settings_token_name) {
        Some(s)
      } else {
        None
      }
    VerificationKey(_) -> None
  }
}

/// The settings instance this transaction is changing, identified among the
/// spent inputs. `expect` on the search result is the point: a transaction that
/// changes no self-identifying settings UTxO is refused.
fn settings_instance(
  self: Transaction,
  settings_token_name: AssetName,
) -> PolicyId {
  expect Some(instance) = list.find_map(
    self.inputs,
    fn(input) { settings_utxo(input, settings_token_name) },
  )
  instance
}

/// Exactly one settings continuation, and it carries `expected` as its `next`.
///
/// Requiring **exactly one** NFT-bearing output at the settings address rules
/// out a decoy: a second output carrying the expected value while the real
/// `Propose` writes something else would otherwise satisfy the check.
fn proposes_expected(
  self: Transaction,
  settings_token_name: AssetName,
  expected: Data,
) -> Bool {
  let settings_policy = settings_instance(self, settings_token_name)
  let settings_addr = from_script(settings_policy)
  let continuations = list.filter(
    self.outputs,
    fn(output) {
      output.address == settings_addr && has_nft_strict(
        output.value,
        settings_policy,
        settings_token_name,
      )
    },
  )
  expect [continuation] = continuations
  expect InlineDatum(continuation_data) = continuation.datum
  expect settings: SettingsDatum = continuation_data
  settings.next == Some(expected)
}
