//// Unit tests for the pre-deadline vote-cancel lock: a cancel before the
//// cutoff window is accepted, one inside it is rejected, and the owner must
//// still authorize.

use aiken/crypto.{VerificationKeyHash}
use aiken/interval
use cardano/address.{VerificationKey, from_script}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/dao/types.{
  ProposalDatum, ProposalStatus, ProposalThresholds, ProposalTimingConfig,
  VoteDatum,
}
use treasury/vote_cancel.{validate_vote_cancel}

const vote_policy =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const proposal_policy =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const owner =
  #"22222222222222222222222222222222222222222222222222222222"

const vote_token = "VOTE"

const proposal_name = "PROP"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

// voting_end = start_time + draft_length + voting_length = 4_000
const start_time = 1_000

const draft_length = 1_000

const voting_length = 2_000

const cancel_cutoff = 500

fn vote_datum() -> VoteDatum {
  VoteDatum {
    stake_owner: VerificationKey(owner),
    proposal: proposal_name,
    voted_option: 0,
    stake: 10,
  }
}

fn proposal_datum() -> ProposalDatum {
  ProposalDatum {
    thresholds: ProposalThresholds {
      create: 100,
      cosign: 50,
      accept: 100,
      vote: 10,
      execute: 200,
    },
    timing_config: ProposalTimingConfig {
      draft_length,
      voting_length,
      tally_length: 3_000,
    },
    start_time,
    status: ProposalStatus.Voting,
    results: [],
  }
}

/// The same poll, one second later: its voting phase ends at 5_000 instead of
/// 4_000, so its cutoff moves with it.
fn later_proposal_datum() -> ProposalDatum {
  ProposalDatum { ..proposal_datum(), start_time: start_time + 1_000 }
}

fn vote_input() -> Input {
  Input {
    output_reference: OutputReference { transaction_id: tx_id, output_index: 0 },
    output: Output {
      address: from_script(vote_policy),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(vote_policy, vote_token, 1),
      datum: InlineDatum(vote_datum()),
      reference_script: None,
    },
  }
}

fn proposal_input_with(datum: ProposalDatum) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: tx_id, output_index: 1 },
    output: Output {
      address: from_script(proposal_policy),
      value: assets.from_asset(proposal_policy, proposal_name, 1),
      datum: InlineDatum(datum),
      reference_script: None,
    },
  }
}

fn proposal_input() -> Input {
  proposal_input_with(proposal_datum())
}

fn cancel_tx_against(
  proposal: Input,
  lower: Int,
  upper: Int,
  signers: List<VerificationKeyHash>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [vote_input(), proposal],
    mint: assets.from_asset(vote_policy, vote_token, -1),
    extra_signatories: signers,
    validity_range: interval.between(lower, upper),
  }
}

fn cancel_tx(
  lower: Int,
  upper: Int,
  signers: List<VerificationKeyHash>,
) -> Transaction {
  cancel_tx_against(proposal_input(), lower, upper, signers)
}

fn validate_against(
  proposal: ProposalDatum,
  lower: Int,
  upper: Int,
  signers: List<VerificationKeyHash>,
) -> Bool {
  validate_vote_cancel(
    proposal_policy,
    cancel_cutoff,
    vote_datum(),
    vote_input().output_reference,
    cancel_tx_against(proposal_input_with(proposal), lower, upper, signers),
  )
}

fn validate(
  lower: Int,
  upper: Int,
  signers: List<VerificationKeyHash>,
) -> Bool {
  validate_vote_cancel(
    proposal_policy,
    cancel_cutoff,
    vote_datum(),
    vote_input().output_reference,
    cancel_tx(lower, upper, signers),
  )
}

test cancel_before_the_cutoff_accepted() {
  validate(3_400, 3_499, [owner])
}

test cancel_inside_the_cutoff_rejected() fail {
  validate(3_500, 3_500, [owner])
}

test cancel_at_voting_end_rejected() fail {
  validate(4_000, 4_000, [owner])
}

test cancel_without_the_owner_signature_rejected() fail {
  validate(3_400, 3_499, [])
}

test cancel_without_burning_the_nft_rejected() fail {
  let tx = Transaction {
    ..placeholder,
    inputs: [vote_input(), proposal_input()],
    extra_signatories: [owner],
    validity_range: interval.between(3_400, 3_499),
  }
  validate_vote_cancel(
    proposal_policy,
    cancel_cutoff,
    vote_datum(),
    vote_input().output_reference,
    tx,
  )
}

test the_cutoff_follows_the_live_polls_timing() {
  // Slot 3_500 is refused for the poll above, whose voting phase ends at 4_000.
  // The spent proposal UTxO here ends at 5_000, so the same slot is still
  // outside its cutoff: the guard reads `voting_end` from the live poll, not
  // from a constant.
  validate_against(later_proposal_datum(), 3_500, 3_500, [owner])
}
