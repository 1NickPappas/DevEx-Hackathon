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
//// the enforcement; these two cases pin the *discriminating* one - a withdrawal
//// a summing rule would refuse - through the compiled spend handler.
////
//// See `openspec/changes/bounded-liquidity-dao` (design D3) and
//// `docs/business-case.md`.
use aiken/interval
use cardano/address.{Credential, VerificationKey, from_script}
use cardano/assets.{Assets}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/dao/locks.{Lock}
use contracts_library/dao/stake/spend.{validate_stake_withdraw}
use contracts_library/dao/types.{StakePositionDatum}

// ------------------------------------------------------------------- fixtures

const stake_hash = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

/// The staked token itself: what the position's stake is denominated in.
const gov_policy = #"22222222222222222222222222222222222222222222222222222222"

const gov_name = "GOV"

/// The position's one-shot NFT, under the stake script's own policy. The spend
/// handler reads it back off the input, so only its uniqueness matters here.
const pos_nft = "POS"

const owner_hash = #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const tx_id = #"1111111111111111111111111111111111111111111111111111111111111111"

/// Two distinct live proposals, so the locks are genuinely concurrent.
const proposal_a = #"01"

const proposal_b = #"02"

/// Both locks are live: their unlock time is past the validity lower bound.
const unlock_time = 2_000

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

fn pos_input(stake: Int) -> Input {
  Input {
    output_reference: pos_ref(),
    output: Output {
      address: from_script(stake_hash),
      value: pos_value(stake),
      datum: NoDatum,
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

/// A position holding 100 staked tokens, locked by both live locks, withdrawing
/// `amount`. Both locks are unexpired at the validity lower bound, so the
/// frozen amount is `max(60, 30) = 60` - and `90` if the locks were summed.
fn withdraws(amount: Int, locks: List<Lock>) -> Bool {
  let now = 500
  let tx = Transaction {
    ..placeholder,
    inputs: [pos_input(100)],
    outputs: [pos_output(100 - amount, stake_datum(locks))],
    extra_signatories: [owner_hash],
    validity_range: interval.after(now),
  }
  validate_stake_withdraw(gov_policy, gov_name, stake_datum(locks), amount, pos_ref(), tx)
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
