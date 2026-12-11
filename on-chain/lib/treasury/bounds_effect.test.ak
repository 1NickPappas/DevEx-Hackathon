//// Unit tests for the bounds-change effect: the change is authorized only when
//// the DAO names the script the winner AND the settings continuation carries
//// exactly the pinned value.

use aiken/crypto.{ScriptHash}
use aiken/interval
use cardano/address.{Script, VerificationKey, from_script}
use cardano/assets.{PolicyId}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Spend, Transaction,
  placeholder,
}
use contracts_library/dao/types.{
  EndProposal, ProposalDatum, ProposalStatus, ProposalThresholds,
  ProposalTimingConfig,
}
use contracts_library/settings/types as settings_types
use treasury/bounds_effect.{authorizes}
use treasury/settings.{FeeTerms, TreasurySettings, min_apply_delay}

const proposal_policy =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const settings_policy =
  #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const effect_hash = #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const other_hash = #"55555555555555555555555555555555555555555555555555555555"

const owner = #"22222222222222222222222222222222222222222222222222222222"

const settings_token_name = "settings"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

const start = 500

const tally_end = start + 6_000

// ------------------------------------------------------------------ fixtures

fn treasury_settings(delay: Int) -> TreasurySettings {
  TreasurySettings {
    apply_delay: delay,
    fee: FeeTerms { beneficiary: VerificationKey(owner), rate_bps: 500 },
  }
}

fn as_data(s: TreasurySettings) -> Data {
  let d: Data = s
  d
}

fn expected() -> Data {
  as_data(treasury_settings(min_apply_delay))
}

fn a_different_value() -> Data {
  as_data(treasury_settings(min_apply_delay * 2))
}

fn tally() -> ProposalDatum {
  ProposalDatum {
    thresholds: ProposalThresholds {
      create: 100,
      cosign: 50,
      accept: 100,
      vote: 10,
      execute: 200,
    },
    timing_config: ProposalTimingConfig {
      draft_length: 1_000,
      voting_length: 2_000,
      tally_length: 3_000,
    },
    start_time: start,
    status: ProposalStatus.Tally { votes: [0, 250] },
    results: [other_hash, effect_hash],
  }
}

fn ref(index: Int) -> OutputReference {
  OutputReference { transaction_id: tx_id, output_index: index }
}

fn prop_input() -> Input {
  Input {
    output_reference: ref(0),
    output: Output {
      address: from_script(proposal_policy),
      value: assets.from_asset(proposal_policy, "PROP", 1),
      datum: InlineDatum(tally()),
      reference_script: None,
    },
  }
}

fn end_r(winner: Option<ScriptHash>) -> Data {
  let r: Data = EndProposal { winner }
  r
}

/// A settings UTxO: the one-shot NFT under the instance's own policy, at the
/// instance's own script address. That pair is what the effect self-identifies
/// it by, so it must be built with the same `policy` in both places.
fn settings_output_at(policy: PolicyId, next: Option<Data>) -> Output {
  Output {
    address: from_script(policy),
    value: assets.from_lovelace(2_000_000)
      |> assets.add(policy, settings_token_name, 1),
    datum: InlineDatum(
      settings_types.SettingsDatum {
        current: expected(),
        next,
        next_apply: None,
      },
    ),
    reference_script: None,
  }
}

/// The settings continuation the `Propose` writes.
fn settings_output(next: Option<Data>) -> Output {
  settings_output_at(settings_policy, next)
}

/// The settings UTxO the `Propose` spends — what the effect identifies.
fn settings_input() -> Input {
  Input {
    output_reference: ref(1),
    output: settings_output_at(settings_policy, None),
  }
}

/// A script input that is *not* a settings UTxO: script credential, no NFT
/// under that policy. The identification must skip it.
fn foreign_script_input() -> Input {
  Input {
    output_reference: ref(2),
    output: Output {
      address: from_script(other_hash),
      value: assets.from_lovelace(5_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

fn closure_tx(
  winner: Option<ScriptHash>,
  outputs: List<Output>,
  extra_inputs: List<Input>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [prop_input(), ..extra_inputs],
    outputs,
    mint: assets.from_asset(proposal_policy, "PROP", -1),
    withdrawals: [Pair(Script(effect_hash), 0)],
    redeemers: [Pair(Spend(ref(0)), end_r(winner))],
    validity_range: interval.after(tally_end),
  }
}

/// The shape of a legitimate proposal closure: the poll names `effect_hash` and
/// the transaction changes the settings instance by spending its UTxO.
fn validate(winner: Option<ScriptHash>, next: Option<Data>) -> Bool {
  authorizes(
    proposal_policy,
    effect_hash,
    settings_token_name,
    expected(),
    closure_tx(winner, [settings_output(next)], [settings_input()]),
  )
}

// -------------------------------------------------------------------- tests

test accepts_when_the_dao_names_it_and_the_value_matches() {
  validate(Some(effect_hash), Some(expected()))
}

test rejects_when_the_value_differs() fail {
  validate(Some(effect_hash), Some(a_different_value()))
}

test rejects_when_another_script_wins() fail {
  validate(Some(other_hash), Some(expected()))
}

test rejects_a_poll_with_no_winner() fail {
  validate(None, Some(expected()))
}

test rejects_when_nothing_is_proposed() fail {
  validate(Some(effect_hash), None)
}

test rejects_a_decoy_continuation() fail {
  // Two NFT-bearing settings outputs: ambiguous, so the check must fail rather
  // than accept the decoy that carries the pinned value.
  authorizes(
    proposal_policy,
    effect_hash,
    settings_token_name,
    expected(),
    closure_tx(
      Some(effect_hash),
      [
        settings_output(Some(expected())),
        settings_output(Some(a_different_value())),
      ],
      [settings_input()],
    ),
  )
}

// -------------------------------------------- identifying the settings UTxO

test accepts_when_a_foreign_script_input_comes_first() {
  // A script credential without the NFT under that same policy is not a
  // settings UTxO: the search must keep looking rather than take the first
  // script input it sees.
  authorizes(
    proposal_policy,
    effect_hash,
    settings_token_name,
    expected(),
    closure_tx(
      Some(effect_hash),
      [settings_output(Some(expected()))],
      [foreign_script_input(), settings_input()],
    ),
  )
}

test rejects_when_no_settings_utxo_is_spent() fail {
  // The pinned value is written, but nothing in the transaction identifies a
  // settings instance — the effect has nothing to authorize.
  authorizes(
    proposal_policy,
    effect_hash,
    settings_token_name,
    expected(),
    closure_tx(Some(effect_hash), [settings_output(Some(expected()))], []),
  )
}

test rejects_a_continuation_at_another_instance() fail {
  // The transaction spends our settings UTxO but writes the continuation at a
  // different script's address, so the identified instance has no `next`.
  authorizes(
    proposal_policy,
    effect_hash,
    settings_token_name,
    expected(),
    closure_tx(
      Some(effect_hash),
      [settings_output_at(other_hash, Some(expected()))],
      [settings_input()],
    ),
  )
}
