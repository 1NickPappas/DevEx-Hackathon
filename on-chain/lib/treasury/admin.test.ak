//// Unit tests for the admin verdict the `treasury_admin` withdraw script
//// composes: the script approves only when the DAO closes a poll naming it the
//// winner, and rejects another winner or a poll with no winner.
////
//// The script body is `am_i_the_winner(proposal_policy, own_hash, self)`, so
//// these tests exercise that composition against a closure transaction.

use aiken/crypto.{ScriptHash}
use aiken/interval
use cardano/address.{Script, from_script}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Spend, Transaction, placeholder,
}
use contracts_library/dao/proposal/effect.{am_i_the_winner}
use contracts_library/dao/types.{
  EndProposal, ProposalDatum, ProposalStatus, ProposalThresholds,
  ProposalTimingConfig,
}

const proposal_policy =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const admin_hash =
  #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const other_hash =
  #"55555555555555555555555555555555555555555555555555555555"

const start = 500

const tally_end = start + 6_000

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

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
    results: [other_hash, admin_hash],
  }
}

fn ref(index: Int) -> OutputReference {
  OutputReference { transaction_id: tx_id, output_index: index }
}

fn prop_input(name: ByteArray, index: Int) -> Input {
  Input {
    output_reference: ref(index),
    output: Output {
      address: from_script(proposal_policy),
      value: assets.from_asset(proposal_policy, name, 1),
      datum: InlineDatum(tally()),
      reference_script: None,
    },
  }
}

fn end_r(winner: Option<ScriptHash>) -> Data {
  let r: Data = EndProposal { winner }
  r
}

fn closure_tx(winner: Option<ScriptHash>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [prop_input("PROP", 0)],
    mint: assets.from_asset(proposal_policy, "PROP", -1),
    withdrawals: [Pair(Script(admin_hash), 0)],
    redeemers: [Pair(Spend(ref(0)), end_r(winner))],
    validity_range: interval.after(tally_end),
  }
}

test admin_approves_when_the_dao_names_it() {
  am_i_the_winner(proposal_policy, admin_hash, closure_tx(Some(admin_hash)))
}

test admin_rejects_another_winner() fail {
  am_i_the_winner(proposal_policy, admin_hash, closure_tx(Some(other_hash)))
}

test admin_rejects_a_poll_with_no_winner() fail {
  am_i_the_winner(proposal_policy, admin_hash, closure_tx(None))
}
