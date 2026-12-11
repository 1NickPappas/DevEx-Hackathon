//// The largest-commitment lock, at the boundary our deployment depends on.
////
//// `contracts_library/dao/stake` freezes the **largest** stake across a
//// position's live locks, not their sum, so one position can back several
//// concurrent proposals without splitting its tokens. That is the property
//// this project sells ("vote on multiple treasury proposals at once"), and
//// `locked_stake` is the library's, not ours - we do not fork the stake
//// validator.
////
//// Why this file exists even though the library tests the same rule: **nothing
//// in our pipeline runs the library's suite**. `locked_stake` could be changed
//// to a sum upstream and every check here would stay green while the promise
//// silently broke. `dao/locks.test.ak` (`locked_is_max_not_sum`,
//// `prop_locked_is_max`) pins the arithmetic and
//// `dao/stake/stake.test.ak` (`prop_withdraw_bound`, `rejects_withdraw_of_locked_stake`)
//// the enforcement; these cases pin the *discriminating* ones - a withdrawal a
//// summing rule would refuse, on two locks and on three, and two concurrent
//// votes - through the compiled spend and vote handlers.
////
//// See `openspec/changes/bounded-liquidity-dao` (design D3) and
//// `docs/business-case.md`.

use aiken/interval
use cardano/address.{Credential, VerificationKey, from_script}
use cardano/assets.{AssetName, Assets}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/dao/locks.{Lock}
use contracts_library/dao/stake/spend.{
  validate_stake_vote, validate_stake_withdraw,
}
use contracts_library/dao/types.{
  DaoSettings, ProposalDatum, ProposalStatus, ProposalThresholds,
  ProposalTimingConfig, StakePositionDatum,
}
use contracts_library/dao/utils.{token_name_from_ref}

// ------------------------------------------------------------------- fixtures

const stake_hash = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

/// The staked token itself: what the position's stake is denominated in.
const gov_policy = #"22222222222222222222222222222222222222222222222222222222"

const gov_name = "GOV"

/// The position's one-shot NFT, under the stake script's own policy. The spend
/// handler reads it back off the input, so only its uniqueness matters here.
const pos_nft = "POS"

const owner_hash = #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const tx_id =
  #"1111111111111111111111111111111111111111111111111111111111111111"

/// Three distinct live proposals, so the locks are genuinely concurrent.
const proposal_a = #"01"

const proposal_b = #"02"

const proposal_c = #"03"

/// Every lock is live: its unlock time is past the validity lower bound.
const unlock_time = 2_000

/// The sibling validators the DAO's settings publish, so a vote can name the
/// poll it reads and mint its artifact under the vote policy.
const proposal_hash =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const vote_hash = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const start_time = 1_000

const draft_length = 1_000

const voting_length = 2_000

/// The unlock time a vote writes: the end of the poll's voting phase.
const vote_unlock = start_time + draft_length + voting_length

fn owner() -> Credential {
  VerificationKey(owner_hash)
}

fn pos_ref() -> OutputReference {
  OutputReference { transaction_id: tx_id, output_index: 0 }
}

fn pos_value(stake: Int) -> Assets {
  assets.from_asset(stake_hash, pos_nft, 1)
    |> assets.add(gov_policy, gov_name, stake)
    |> assets.merge(assets.from_lovelace(2_000_000))
}

fn pos_input(stake: Int, datum: StakePositionDatum) -> Input {
  Input {
    output_reference: pos_ref(),
    output: Output {
      address: from_script(stake_hash),
      value: pos_value(stake),
      datum: InlineDatum(datum),
      reference_script: None,
    },
  }
}

fn pos_output(stake: Int, datum: StakePositionDatum) -> Output {
  Output {
    address: from_script(stake_hash),
    value: pos_value(stake),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn stake_datum(locks: List<Lock>) -> StakePositionDatum {
  StakePositionDatum { owner: owner(), delegatee: None, locks }
}

// ------------------------------------------------------------ withdraw fixtures

/// A position holding `stake` staked tokens, locked by `locks`, withdrawing
/// `amount`. Every lock is unexpired at the validity lower bound, so the frozen
/// amount is `max` over `locks` - and their sum if the rule summed.
fn withdraws_from(stake: Int, amount: Int, locks: List<Lock>) -> Bool {
  let now = 500
  let tx = Transaction {
    ..placeholder,
    inputs: [pos_input(stake, stake_datum(locks))],
    outputs: [pos_output(stake - amount, stake_datum(locks))],
    extra_signatories: [owner_hash],
    validity_range: interval.after(now),
  }
  validate_stake_withdraw(
    gov_policy,
    gov_name,
    stake_datum(locks),
    amount,
    pos_ref(),
    tx,
  )
}

/// The same, on a position holding 100 staked tokens: both locks are unexpired
/// at the validity lower bound, so the frozen amount is `max(60, 30) = 60` -
/// and `90` if the locks were summed.
fn withdraws(amount: Int, locks: List<Lock>) -> Bool {
  withdraws_from(100, amount, locks)
}

// -------------------------------------------------------------- vote fixtures

fn dao_settings() -> DaoSettings {
  DaoSettings {
    thresholds: ProposalThresholds {
      create: 100,
      cosign: 50,
      accept: 100,
      vote: 10,
      execute: 200,
    },
    timings: ProposalTimingConfig {
      draft_length,
      voting_length,
      tally_length: 3_000,
    },
    stake_validator: stake_hash,
    proposal_validator: proposal_hash,
    vote_validator: vote_hash,
  }
}

/// The poll, as a reference input: a vote reads it and never spends it.
fn poll_ref(proposal_id: AssetName) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: tx_id, output_index: 1 },
    output: Output {
      address: from_script(proposal_hash),
      value: assets.from_asset(proposal_hash, proposal_id, 1),
      datum: InlineDatum(proposal_datum()),
      reference_script: None,
    },
  }
}

fn proposal_datum() -> ProposalDatum {
  ProposalDatum {
    thresholds: dao_settings().thresholds,
    timing_config: dao_settings().timings,
    start_time,
    status: ProposalStatus.Voting,
    results: [],
  }
}

/// The lock a vote writes: the position's whole stake, until voting ends.
fn vote_lock(proposal_id: AssetName) -> Lock {
  Lock { proposal_id, unlock_time: vote_unlock, stake: 100 }
}

/// A vote on `proposal_id` by the position whose datum holds `held`, writing
/// `continuation` as the position's new locks. The 100 staked tokens stay put;
/// the vote mints its artifact under the vote validator's policy.
fn votes(
  held: List<Lock>,
  proposal_id: AssetName,
  continuation: List<Lock>,
) -> Bool {
  let own = pos_ref()
  validate_stake_vote(
    dao_settings(),
    gov_policy,
    gov_name,
    stake_datum(held),
    proposal_id,
    own,
    Transaction {
      ..placeholder,
      inputs: [pos_input(100, stake_datum(held))],
      reference_inputs: [poll_ref(proposal_id)],
      outputs: [pos_output(100, stake_datum(continuation))],
      mint: assets.from_asset(vote_hash, token_name_from_ref(own), 1),
      extra_signatories: [owner_hash],
      validity_range: interval.between(500, vote_unlock),
    },
  )
}

// -------------------------------------------------------------------- cases

fn two_live_locks() -> List<Lock> {
  [
    Lock { proposal_id: proposal_a, unlock_time, stake: 60 },
    Lock { proposal_id: proposal_b, unlock_time, stake: 30 },
  ]
}

test accepts_the_withdrawal_a_summing_rule_would_refuse() {
  // 40 is free because the frozens are the *max* (60), not the sum (90). A rule
  // that summed concurrent locks would refuse this exact withdrawal, which is
  // what would stop a position from backing several proposals at once.
  withdraws(40, two_live_locks())
}

test refuses_the_withdrawal_past_the_largest_commitment() fail {
  // One token past free: the frozen amount is exactly the largest lock, so 41
  // must not be withdrawable.
  withdraws(41, two_live_locks())
}

/// Three live locks whose largest (100) exceeds the sum of the other two (60).
fn three_live_locks() -> List<Lock> {
  [
    Lock { proposal_id: proposal_a, unlock_time, stake: 100 },
    Lock { proposal_id: proposal_b, unlock_time, stake: 30 },
    Lock { proposal_id: proposal_c, unlock_time, stake: 30 },
  ]
}

test a_withdrawal_above_the_sum_of_two_locks_is_accepted_within_the_largest() {
  // The counterfactual, stated the only honest way. 70 is above the sum of the
  // two smaller locks (30 + 30 = 60): those two add *nothing* to what is
  // frozen, which is the largest single lock (100) alone. A rule that summed
  // the three commitments (160) would leave only 40 of the position's 200 free
  // and would refuse this withdrawal; the max rule leaves 100 and admits it.
  withdraws_from(200, 70, three_live_locks())
}

test two_polls_can_be_voted_with_the_same_stake() {
  // The first vote locks the whole position on A; the second, on B, is admitted
  // with A's lock already recorded, and neither continuation loses a staked
  // token. The same 100 tokens back both polls; only a second vote on the *same*
  // poll is refused.
  and {
    votes([], proposal_a, [vote_lock(proposal_a)]),
    votes(
      [vote_lock(proposal_a)],
      proposal_b,
      [vote_lock(proposal_a), vote_lock(proposal_b)],
    ),
  }
}

test a_second_vote_does_not_consume_the_first_commitment() {
  // The second vote's continuation still carries A's lock verbatim beside B's,
  // and a continuation that dropped A - a rule that consumed the earlier
  // commitment - is refused.
  and {
    votes(
      [vote_lock(proposal_a)],
      proposal_b,
      [vote_lock(proposal_a), vote_lock(proposal_b)],
    ),
    !votes([vote_lock(proposal_a)], proposal_b, [vote_lock(proposal_b)]),
  }
}
