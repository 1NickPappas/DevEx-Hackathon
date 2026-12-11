//// Treasury — the pre-deadline vote-cancel lock.
////
//// Fork of the library's `validate_vote_cancel` (Blueprint B, capability
//// `dao-governance`). The reference lets a stake owner cancel at any time
//// before their vote is tallied; a last-second cancel can flip a close
//// decision, so this fork additionally rejects any cancel whose validity
//// interval reaches into the final `cancel_cutoff` milliseconds of the
//// proposal's voting phase.
////
//// The fork reads the poll's timing out of the transaction's **reference**
//// inputs, where the vote mint already requires the poll to be
//// (`dao/vote/mint.validate_mint_vote`). It must not be a spent input: a poll
//// in its voting phase can only be spent with `EndVotingStage`, which requires
//// the validity range to reach `voting_end` — the exact opposite of this
//// guard's `upper < voting_end - cancel_cutoff`. Reading the poll as an input
//// therefore admits no transaction at all, forbidding the last-second cancel
//// *and* every legitimate one; reading it as a reference input leaves the poll
//// untouched, which is what a cancel requires.
////
//// Everything else is the reference rule: the stake owner authorizes, and the
//// vote's own NFT is burned rather than carried into an output.

use aiken/interval.{Finite}
use cardano/address.{Script}
use cardano/assets.{PolicyId, quantity_of}
use cardano/transaction.{InlineDatum, OutputReference, Transaction, find_input}
use contracts_library/authorization.{is_authorized}
use contracts_library/dao/types.{ProposalDatum, VoteDatum}
use contracts_library/dao/utils.{find_proposal_input, get_unique_token_name}

/// Whether the vote's own NFT is burned in this transaction.
///
/// Duplicated from the reference `dao/vote/spend` (it is private there).
fn nft_burned(self: Transaction, own_ref: OutputReference) -> Bool {
  let Transaction { inputs, mint, .. } = self
  expect Some(own_input) = find_input(inputs, own_ref)
  expect Script(own_hash) = own_input.output.address.payment_credential
  let own_nft = get_unique_token_name(own_input.output.value, own_hash)
  quantity_of(mint, own_hash, own_nft) == -1
}

/// `Cancel`: the stake owner withdraws the vote before it is tallied, burning
/// its NFT — but never inside the final `cancel_cutoff` ms of the voting phase.
///
/// The guard reads the live proposal UTxO — located by the vote's recorded
/// `proposal` token name under `proposal_policy` among the transaction's
/// **reference inputs**, the same slot the vote mint required it in — for its
/// timing, and requires the transaction's **whole** validity interval to end
/// before `voting_end - cancel_cutoff`, where
/// `voting_end = start_time + draft_length + voting_length`. Using the upper
/// bound keeps the guard conservative: a transaction that could still land
/// inside the window is rejected. The poll itself is left unspent: a cancel
/// moves only the vote.
///
/// > [!WARNING]
/// > The proposal UTxO must be a **reference input** holding **only** its NFT
/// > and lovelace with an inline `ProposalDatum`, and the validity range must
/// > have a **finite upper bound**. Otherwise the transaction **fails** — a
/// > cancel that does not present the poll cannot be checked against the
/// > cutoff, so it is refused rather than allowed unguarded.
pub fn validate_vote_cancel(
  proposal_policy: PolicyId,
  cancel_cutoff: Int,
  datum: VoteDatum,
  own_ref: OutputReference,
  self: Transaction,
) -> Bool {
  let Transaction { reference_inputs, extra_signatories, withdrawals, .. } = self
  let proposal_input = find_proposal_input(
    reference_inputs,
    proposal_policy,
    datum.proposal,
  )
  expect InlineDatum(proposal_data) = proposal_input.output.datum
  expect proposal: ProposalDatum = proposal_data
  expect Finite(upper) = self.validity_range.upper_bound.bound_type
  let voting_end = proposal.start_time + proposal.timing_config.draft_length + proposal.timing_config.voting_length
  and {
    is_authorized(datum.stake_owner, extra_signatories, withdrawals),
    nft_burned(self, own_ref),
    upper < voting_end - cancel_cutoff,
  }
}
