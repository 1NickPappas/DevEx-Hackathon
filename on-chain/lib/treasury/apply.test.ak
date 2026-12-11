//// Unit tests for the permissionless settings-lifecycle authorizer. It approves
//// exactly two things: the **creation** of a self-identified settings instance
//// (an output at `from_script(s)` receiving the `+1` mint of `(s, settings)`,
//// with no input holding that token — the library authorises the launch with
//// `apply_auth` too), and the **apply** of such an instance (a self-identified
//// settings UTxO spent with an `Apply` redeemer). Everything else is refused:
//// a mint with no receiving output, a re-mint over a live instance, a token
//// tied to the wrong policy, a missing settings input, a `Propose` or `Close`
//// redeemer, and a script input whose address credential and NFT policy
//// disagree.

use cardano/address.{from_script, from_verification_key}
use cardano/assets.{Assets, PolicyId}
use cardano/transaction.{
  Input, NoDatum, Output, OutputReference, ScriptPurpose, Spend, Transaction,
  placeholder,
}
use contracts_library/settings/types.{Apply, Close, Propose}
use treasury/apply.{authorizes}

const settings_policy =
  #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const other_policy = #"55555555555555555555555555555555555555555555555555555555"

const owner = #"22222222222222222222222222222222222222222222222222222222"

const settings_token_name = "settings"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

// ------------------------------------------------------------------ fixtures

fn ref(index: Int) -> OutputReference {
  OutputReference { transaction_id: tx_id, output_index: index }
}

/// An input at `credential_policy`'s script address carrying a one-shot token
/// under `nft_policy`. A settings UTxO is exactly the case where both are the
/// same policy; splitting them lets a test move one half at a time.
fn input_at(
  credential_policy: PolicyId,
  nft_policy: PolicyId,
  index: Int,
) -> Input {
  Input {
    output_reference: ref(index),
    output: Output {
      address: from_script(credential_policy),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(nft_policy, settings_token_name, 1),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// A settings UTxO: the one-shot NFT under the instance's own policy, at the
/// instance's own script address. That pair is what both branches identify it
/// by, so it is built with the same policy in both places.
fn settings_utxo(policy: PolicyId, index: Int) -> Input {
  input_at(policy, policy, index)
}

fn settings_input() -> Input {
  settings_utxo(settings_policy, 1)
}

/// A settings continuation/creation output at `policy`'s own script address
/// carrying the one-shot token under that same policy.
fn settings_output(policy: PolicyId) -> Output {
  Output {
    address: from_script(policy),
    value: assets.from_lovelace(2_000_000)
      |> assets.add(policy, settings_token_name, 1),
    datum: NoDatum,
    reference_script: None,
  }
}

/// A pubkey input, never a settings UTxO.
fn pubkey_input() -> Input {
  Input {
    output_reference: ref(2),
    output: Output {
      address: from_verification_key(owner),
      value: assets.from_lovelace(5_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// A one-shot settings NFT minted under `policy`.
fn minted(policy: PolicyId) -> Assets {
  assets.from_asset(policy, settings_token_name, 1)
}

fn apply_r() -> Data {
  let r: Data = Apply { out_ix: 0 }
  r
}

fn propose_r() -> Data {
  let r: Data = Propose { out_ix: 0 }
  r
}

fn close_r() -> Data {
  let r: Data = Close
  r
}

fn spend_tx(
  inputs: List<Input>,
  redeemers: Pairs<ScriptPurpose, Data>,
) -> Transaction {
  Transaction { ..placeholder, inputs, redeemers }
}

fn creation_tx(
  inputs: List<Input>,
  outputs: List<Output>,
  mint: Assets,
) -> Transaction {
  Transaction { ..placeholder, inputs, outputs, mint }
}

// ------------------------------------------------- creation (the launch) branch

test accepts_a_self_identified_settings_creation() {
  authorizes(
    settings_token_name,
    creation_tx(
      [pubkey_input()],
      [settings_output(settings_policy)],
      minted(settings_policy),
    ),
  )
}

test rejects_a_mint_that_no_settings_output_receives() {
  // The token is minted under `settings_policy`, but no output at
  // `from_script(s)` receives it - nothing is being created. The branch must
  // not degrade into "some token with this name was minted".
  !authorizes(
    settings_token_name,
    creation_tx(
      [pubkey_input()],
      [
        Output {
          ..settings_output(settings_policy),
          address: from_verification_key(owner),
        },
      ],
      minted(settings_policy),
    ),
  )
}

test rejects_a_mint_tied_to_another_policys_output() {
  // The receiving output is self-consistent for `other_policy`, but the token
  // is minted under `settings_policy`: the mint and the output disagree.
  !authorizes(
    settings_token_name,
    creation_tx(
      [pubkey_input()],
      [settings_output(other_policy)],
      minted(settings_policy),
    ),
  )
}

test rejects_a_re_mint_over_a_live_instance() {
  // An input already carries the one-shot token: this is a re-mint of a live
  // instance, not a birth.
  !authorizes(
    settings_token_name,
    creation_tx(
      [settings_input()],
      [settings_output(settings_policy)],
      minted(settings_policy),
    ),
  )
}

// -------------------------------------------------------- apply (change) branch

test accepts_an_apply_on_a_self_identified_settings_input() {
  authorizes(
    settings_token_name,
    spend_tx([settings_input()], [Pair(Spend(ref(1)), apply_r())]),
  )
}

test rejects_when_no_settings_input_is_spent() {
  // The transaction is otherwise the apply shape, but spends only a pubkey
  // input: there is nothing for the apply branch to bind the approval to (and
  // nothing is being created either).
  !authorizes(
    settings_token_name,
    spend_tx([pubkey_input()], [Pair(Spend(ref(2)), apply_r())]),
  )
}

test rejects_when_the_settings_redeemer_is_propose() fail {
  authorizes(
    settings_token_name,
    spend_tx([settings_input()], [Pair(Spend(ref(1)), propose_r())]),
  )
}

test rejects_when_the_settings_redeemer_is_close() fail {
  authorizes(
    settings_token_name,
    spend_tx([settings_input()], [Pair(Spend(ref(1)), close_r())]),
  )
}

test rejects_an_apply_redeemer_keyed_to_another_purpose() {
  // An `Apply` exists, but not for the settings input's own `Spend`: matching
  // by presence alone would let any apply elsewhere in the transaction stand
  // in for this instance's.
  !authorizes(
    settings_token_name,
    spend_tx([settings_input()], [Pair(Spend(ref(2)), apply_r())]),
  )
}

test rejects_when_no_redeemer_is_recorded() {
  !authorizes(settings_token_name, spend_tx([settings_input()], []))
}

test rejects_when_the_credential_is_not_the_nft_policy() {
  // Address at the settings policy, token minted under a different policy: the
  // two halves of the identification disagree.
  !authorizes(
    settings_token_name,
    spend_tx(
      [input_at(settings_policy, other_policy, 1)],
      [Pair(Spend(ref(1)), apply_r())],
    ),
  )
}

test rejects_when_the_nft_policy_is_not_the_credential() {
  // The mirror image: the token is the settings one, the address is not.
  !authorizes(
    settings_token_name,
    spend_tx(
      [input_at(other_policy, settings_policy, 1)],
      [Pair(Spend(ref(1)), apply_r())],
    ),
  )
}
