//// Unit tests for the bounds-change effect: the change is authorized only when
//// the DAO names the script the winner AND the settings continuation carries
//// exactly the pinned value.

use aiken/crypto.{ScriptHash}
use aiken/interval
use cardano/address.{Script, VerificationKey, from_script}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Spend, Transaction, placeholder,
}
use contracts_library/dao/types.{
  EndProposal, ProposalDatum, ProposalStatus, ProposalThresholds,
  ProposalTimingConfig,
}
use contracts_library/settings/types as settings_types
use treasury/bounds_effect.{authorizes}
use treasury/settings.{AssetCap, FeeTerms, TreasurySettings, min_apply_delay}

const proposal_policy =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const settings_policy =
  #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const effect_hash =
  #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const other_hash =
  #"55555555555555555555555555555555555555555555555555555555"

const owner =
  #"22222222222222222222222222222222222222222222222222222222"

const settings_token_name = "settings"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

const start = 500

const tally_end = start + 6_000

// ------------------------------------------------------------------ fixtures

fn treasury_settings(ada_cap: Int) -> TreasurySettings {
  TreasurySettings {
    apply_delay: min_apply_delay,
    recipients: [VerificationKey(owner)],
    ada_cap_per_epoch: ada_cap,
    asset_caps: [
      AssetCap { policy: settings_policy, name: "USDCx", cap: 10_000_000 },
    ],
    fee: FeeTerms {
      beneficiary: VerificationKey(owner),
      management_rate_bps: 50,
      performance_rate_bps: 1_500,
      benchmark_bps: 300,
    },
  }
}

fn as_data(s: TreasurySettings) -> Data {
  let d: Data = s
  d
}

fn expected() -> Data {
  as_data(treasury_settings(50_000_000_000))
}

fn a_different_value() -> Data {
  as_data(treasury_settings(999_999_999_999))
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

/// A settings continuation: the NFT plus ada, carrying `next`.
fn settings_output(next: Option<Data>) -> Output {
  Output {
    address: from_script(settings_policy),
    value: assets.from_lovelace(2_000_000)
      |> assets.add(settings_policy, settings_token_name, 1),
    datum: InlineDatum(
      settings_types.SettingsDatum { current: expected(), next, next_apply: None },
    ),
    reference_script: None,
  }
}

fn closure_tx(
  winner: Option<ScriptHash>,
  outputs: List<Output>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [prop_input()],
    outputs,
    mint: assets.from_asset(proposal_policy, "PROP", -1),
    withdrawals: [Pair(Script(effect_hash), 0)],
    redeemers: [Pair(Spend(ref(0)), end_r(winner))],
    validity_range: interval.after(tally_end),
  }
}

fn validate(winner: Option<ScriptHash>, next: Option<Data>) -> Bool {
  authorizes(
    proposal_policy,
    effect_hash,
    settings_policy,
    settings_token_name,
    expected(),
    closure_tx(winner, [settings_output(next)]),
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
    settings_policy,
    settings_token_name,
    expected(),
    closure_tx(
      Some(effect_hash),
      [settings_output(Some(expected())), settings_output(Some(a_different_value()))],
    ),
  )
}
