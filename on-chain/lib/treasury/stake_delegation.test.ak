//// Unit tests for the delegation effect (`treasury_stake_delegation`).
////
//// The effect only proves the poll: it must run only for a poll that named it
//// the winner and carries the immutable `results = [effect, pool]` commitment.
//// The delegation certificate itself is checked by `treasury_stake`, so these
//// tests carry a certificate for realism but do not make it the subject.

use aiken/crypto.{ScriptHash}
use cardano/address.{Script, from_script}
use cardano/assets
use cardano/certificate.{
  Certificate, DelegateBlockProduction, DelegateCredential, StakePoolId,
}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Spend, Transaction, placeholder,
}
use contracts_library/dao/types.{
  EndProposal, ProposalDatum, ProposalStatus, ProposalThresholds,
  ProposalTimingConfig,
}
use treasury/stake_delegation.{authorizes}

const stake_hash = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const proposal_policy =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const delegation_effect =
  #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const other_effect = #"ffffffffffffffffffffffffffffffffffffffffffffffffffffffff"

const pool_a = #"11111111111111111111111111111111111111111111111111111111"

const pool_b = #"22222222222222222222222222222222222222222222222222222222"

const proposal_name = "PROP"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

fn ref(index: Int) -> OutputReference {
  OutputReference { transaction_id: tx_id, output_index: index }
}

fn proposal_datum(results: List<ScriptHash>) -> ProposalDatum {
  ProposalDatum {
    thresholds: ProposalThresholds {
      create: 1,
      cosign: 1,
      accept: 1,
      vote: 1,
      execute: 1,
    },
    timing_config: ProposalTimingConfig {
      draft_length: 1,
      voting_length: 1,
      tally_length: 1,
    },
    start_time: 0,
    status: ProposalStatus.Voting,
    results,
  }
}

fn proposal_input(results: List<ScriptHash>) -> Input {
  Input {
    output_reference: ref(0),
    output: Output {
      address: from_script(proposal_policy),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(proposal_policy, proposal_name, 1),
      datum: InlineDatum(proposal_datum(results)),
      reference_script: None,
    },
  }
}

fn end_redeemer(winner: Option<ScriptHash>) -> Data {
  let r: Data = EndProposal { winner }
  r
}

fn delegation_cert(pool: StakePoolId) -> Certificate {
  DelegateCredential {
    credential: Script(stake_hash),
    delegate: DelegateBlockProduction { stake_pool: pool },
  }
}

fn effect_tx(
  winner: Option<ScriptHash>,
  results: List<ScriptHash>,
  certificates: List<Certificate>,
  effect_withdrawal: Bool,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [proposal_input(results)],
    withdrawals: if effect_withdrawal {
      [Pair(Script(delegation_effect), 0)]
    } else {
      []
    },
    certificates,
    redeemers: [Pair(Spend(ref(0)), end_redeemer(winner))],
  }
}

fn validate(tx: Transaction) -> Bool {
  authorizes(proposal_policy, delegation_effect, tx)
}

test stake_delegation_accepts_the_voted_delegation() {
  validate(
    effect_tx(
      Some(delegation_effect),
      [delegation_effect, pool_a],
      [delegation_cert(pool_a)],
      True,
    ),
  )
}

test stake_delegation_accepts_the_voted_change() {
  validate(
    effect_tx(
      Some(delegation_effect),
      [delegation_effect, pool_b],
      [delegation_cert(pool_b)],
      True,
    ),
  )
}

test stake_delegation_refuses_another_winner() fail {
  validate(
    effect_tx(
      Some(other_effect),
      [delegation_effect, pool_a],
      [delegation_cert(pool_a)],
      True,
    ),
  )
}

test stake_delegation_refuses_without_the_effect_withdrawal() fail {
  validate(
    effect_tx(
      Some(delegation_effect),
      [delegation_effect, pool_a],
      [delegation_cert(pool_a)],
      False,
    ),
  )
}

test stake_delegation_refuses_a_poll_whose_first_option_is_not_the_effect() fail {
  validate(
    effect_tx(
      Some(delegation_effect),
      [other_effect, pool_a],
      [delegation_cert(pool_a)],
      True,
    ),
  )
}

test stake_delegation_refuses_without_a_poll() fail {
  let tx = Transaction {
    ..placeholder,
    inputs: [],
    withdrawals: [Pair(Script(delegation_effect), 0)],
    certificates: [delegation_cert(pool_a)],
  }
  validate(tx)
}
