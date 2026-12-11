//// Unit tests for the pre-deadline vote-cancel lock: a cancel before the
//// cutoff window is accepted, one inside it is rejected, and the owner must
//// still authorize. The poll is a **reference** input throughout, as it must
//// be on chain: spending it would need `EndVotingStage`, whose
//// `lower >= voting_end` cannot hold together with the guard's
//// `upper < voting_end - cancel_cutoff`.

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

const vote_policy = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const proposal_policy =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const owner = #"22222222222222222222222222222222222222222222222222222222"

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

/// The poll, as the vote mint already requires it: a reference input.
fn proposal_ref_with(datum: ProposalDatum) -> Input {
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

fn proposal_ref() -> Input {
  proposal_ref_with(proposal_datum())
}

fn cancel_tx_against(
  proposal: Input,
  lower: Int,
  upper: Int,
  signers: List<VerificationKeyHash>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [vote_input()],
    reference_inputs: [proposal],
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
  cancel_tx_against(proposal_ref(), lower, upper, signers)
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
    cancel_tx_against(proposal_ref_with(proposal), lower, upper, signers),
  )
}

fn validate(lower: Int, upper: Int, signers: List<VerificationKeyHash>) -> Bool {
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
    inputs: [vote_input()],
    reference_inputs: [proposal_ref()],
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

test cancel_without_the_poll_reference_input_rejected() fail {
  // The guard reads the poll's timing out of the reference inputs, so a cancel
  // that does not present the poll cannot be checked against the cutoff - and
  // is refused rather than let through unguarded.
  let tx = Transaction {
    ..placeholder,
    inputs: [vote_input()],
    reference_inputs: [],
    mint: assets.from_asset(vote_policy, vote_token, -1),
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

test cancel_spending_the_poll_instead_of_referencing_it_rejected() fail {
  // Spending the poll is what makes a legit cancel impossible on chain (a
  // voting-phase poll can only be spent with `EndVotingStage`, whose
  // `lower >= voting_end` contradicts this guard). The lookup must read the
  // reference inputs, so the spent shape is refused here.
  let tx = Transaction {
    ..placeholder,
    inputs: [vote_input(), proposal_ref()],
    reference_inputs: [],
    mint: assets.from_asset(vote_policy, vote_token, -1),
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

/// The boundary pair, read off the live poll: slot 3_500 is inside the cutoff
/// for the poll below, whose `voting_end - cancel_cutoff` is 3_500, and 3_499
/// is outside it. The tests above assert exactly that pair; nothing here uses a
/// timestamp the poll does not carry.
test the_cutoff_follows_the_live_polls_timing() {
  // Slot 3_500 is refused for the poll above, whose voting phase ends at 4_000.
  // The referenced proposal UTxO here ends at 5_000, so the same slot is still
  // outside its cutoff: the guard reads `voting_end` from the live poll, not
  // from a constant.
  validate_against(later_proposal_datum(), 3_500, 3_500, [owner])
}
