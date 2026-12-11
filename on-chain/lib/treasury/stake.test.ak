//// Unit tests for the treasury stake credential (`treasury_stake`).
////
//// Each refusal names the rule that produced it. Harvest tests use the exact
//// wallet-continuation shape the wallet later spends; certificate tests pin the
//// registration / delegation split, and the delegation cases pin the poll's
//// `results = [delegation_effect, pool]` commitment.

use aiken/crypto.{ScriptHash}
use cardano/address.{
  Address, Inline, Script, from_script, from_verification_key,
}
use cardano/assets
use cardano/certificate.{
  AlwaysAbstain, Certificate, DelegateBlockProduction, DelegateBoth,
  DelegateCredential, DelegateVote, RegisterAndDelegateCredential,
  RegisterCredential, StakePoolId, UnregisterCredential,
}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Spend, Transaction,
  placeholder,
}
use contracts_library/dao/types.{
  EndProposal, ProposalDatum, ProposalStatus, ProposalThresholds,
  ProposalTimingConfig,
}
use contracts_library/smart_wallet/types as wallet_types
use treasury/stake.{validate_certificate, validate_withdrawal}

const treasury_policy =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const stake_hash = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const proposal_policy =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const delegation_effect =
  #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const other_effect = #"ffffffffffffffffffffffffffffffffffffffffffffffffffffffff"

const pool_a = #"11111111111111111111111111111111111111111111111111111111"

const pool_b = #"22222222222222222222222222222222222222222222222222222222"

const stranger = #"33333333333333333333333333333333333333333333333333333333"

const wallet_token = "WALLET"

const proposal_name = "PROP"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

fn ref(index: Int) -> OutputReference {
  OutputReference { transaction_id: tx_id, output_index: index }
}

fn treasury_address() -> Address {
  Address {
    payment_credential: Script(treasury_policy),
    stake_credential: Some(Inline(Script(stake_hash))),
  }
}

fn wallet_datum() -> wallet_types.WalletDatum {
  wallet_types.WalletDatum { spenders: [], depositors: [] }
}

/// A treasury continuation carrying the wallet NFT and its datum — the shape
/// `smart_wallet.validate_deposit` recreates and the spend path can later use.
fn treasury_output(lovelace: Int) -> Output {
  Output {
    address: treasury_address(),
    value: assets.from_lovelace(lovelace)
      |> assets.add(treasury_policy, wallet_token, 1),
    datum: InlineDatum(wallet_datum()),
    reference_script: None,
  }
}

/// A lookalike at the treasury address that lacks the wallet NFT: the wallet
/// could never spend it.
fn treasury_output_without_nft(lovelace: Int) -> Output {
  Output {
    address: treasury_address(),
    value: assets.from_lovelace(lovelace),
    datum: InlineDatum(wallet_datum()),
    reference_script: None,
  }
}

fn harvest_tx(amount: Int, outputs: List<Output>) -> Transaction {
  Transaction {
    ..placeholder,
    withdrawals: [Pair(Script(stake_hash), amount)],
    outputs,
  }
}

fn validate_harvest(amount: Int, outputs: List<Output>) -> Bool {
  validate_withdrawal(
    treasury_policy,
    wallet_token,
    Script(stake_hash),
    harvest_tx(amount, outputs),
  )
}

/// The pool a delegation poll commits: `results = [effect, pool]`.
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

fn delegation_tx(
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

fn delegation_cert(pool: StakePoolId) -> Certificate {
  DelegateCredential {
    credential: Script(stake_hash),
    delegate: DelegateBlockProduction { stake_pool: pool },
  }
}

fn validate_delegation(certificate: Certificate, tx: Transaction) -> Bool {
  validate_certificate(proposal_policy, delegation_effect, certificate, tx)
}

// ---------------------------------------------------------------- registration

test treasury_stake_accepts_registration() {
  validate_certificate(
    proposal_policy,
    delegation_effect,
    RegisterCredential { credential: Script(stake_hash), deposit: Never },
    placeholder,
  )
}

test treasury_stake_refuses_deregistration() fail {
  validate_certificate(
    proposal_policy,
    delegation_effect,
    UnregisterCredential { credential: Script(stake_hash), refund: Never },
    placeholder,
  )
}

test treasury_stake_refuses_register_and_delegate() fail {
  // A combined certificate would carry a delegation without the vote.
  validate_certificate(
    proposal_policy,
    delegation_effect,
    RegisterAndDelegateCredential {
      credential: Script(stake_hash),
      delegate: DelegateBlockProduction { stake_pool: pool_a },
      deposit: 2_000_000,
    },
    delegation_tx(
      Some(delegation_effect),
      [delegation_effect, pool_a],
      [],
      True,
    ),
  )
}

// ------------------------------------------------------------------- harvest

test treasury_stake_accepts_a_harvest_that_pays_the_treasury() {
  validate_harvest(1_000_000, [treasury_output(5_000_000)])
}

test treasury_stake_accepts_a_harvest_alongside_another_output() {
  let payout = Output {
    address: from_verification_key(stranger),
    value: assets.from_lovelace(1_000_000),
    datum: NoDatum,
    reference_script: None,
  }
  validate_harvest(1_000_000, [payout, treasury_output(5_000_000)])
}

test treasury_stake_refuses_a_harvest_that_does_not_pay_the_treasury() fail {
  let elsewhere = Output {
    address: from_verification_key(stranger),
    value: assets.from_lovelace(5_000_000)
      |> assets.add(treasury_policy, wallet_token, 1),
    datum: InlineDatum(wallet_datum()),
    reference_script: None,
  }
  validate_harvest(1_000_000, [elsewhere])
}

test treasury_stake_refuses_a_harvest_paid_to_the_enterprise_address() fail {
  // Payment credential alone is not the treasury: the stake credential is part
  // of the address the wallet's rules recreate.
  let enterprise = Output {
    address: from_script(treasury_policy),
    value: assets.from_lovelace(5_000_000)
      |> assets.add(treasury_policy, wallet_token, 1),
    datum: InlineDatum(wallet_datum()),
    reference_script: None,
  }
  validate_harvest(1_000_000, [enterprise])
}

test treasury_stake_refuses_a_harvest_with_a_foreign_datum() fail {
  let foreign = Output { ..treasury_output(5_000_000), datum: InlineDatum(42) }
  validate_harvest(1_000_000, [foreign])
}

test treasury_stake_refuses_a_harvest_without_the_wallet_nft() fail {
  // The datum and address alone would create a UTxO the wallet cannot spend.
  validate_harvest(1_000_000, [treasury_output_without_nft(5_000_000)])
}

test treasury_stake_refuses_a_harvest_short_of_the_withdrawal() fail {
  validate_harvest(2_000_000, [treasury_output(1_999_999)])
}

test treasury_stake_refuses_a_harvest_with_a_reference_script() fail {
  let with_reference = Output {
    ..treasury_output(5_000_000),
    reference_script: Some(other_effect),
  }
  validate_harvest(1_000_000, [with_reference])
}

test treasury_stake_refuses_a_zero_withdrawal() fail {
  // A zero withdrawal would let this script double as a generic withdraw-0
  // authoriser for every contract that looks for its credential.
  validate_harvest(0, [treasury_output(5_000_000)])
}

test treasury_stake_refuses_a_negative_withdrawal() fail {
  validate_harvest(-1, [treasury_output(5_000_000)])
}

// ------------------------------------------------------------- delegation (yes)

test treasury_stake_accepts_a_voted_delegation() {
  validate_delegation(
    delegation_cert(pool_a),
    delegation_tx(
      Some(delegation_effect),
      [delegation_effect, pool_a],
      [delegation_cert(pool_a)],
      True,
    ),
  )
}

test treasury_stake_accepts_a_voted_delegation_change() {
  validate_delegation(
    delegation_cert(pool_b),
    delegation_tx(
      Some(delegation_effect),
      [delegation_effect, pool_b],
      [delegation_cert(pool_b)],
      True,
    ),
  )
}

// -------------------------------------------------------------- delegation (no)

test treasury_stake_refuses_delegation_without_a_poll() fail {
  let tx = Transaction {
    ..placeholder,
    inputs: [],
    withdrawals: [Pair(Script(delegation_effect), 0)],
    certificates: [delegation_cert(pool_a)],
  }
  validate_delegation(delegation_cert(pool_a), tx)
}

test treasury_stake_refuses_delegation_when_the_poll_has_no_winner() fail {
  validate_delegation(
    delegation_cert(pool_a),
    delegation_tx(
      None,
      [delegation_effect, pool_a],
      [delegation_cert(pool_a)],
      True,
    ),
  )
}

test treasury_stake_refuses_delegation_named_by_another_winner() fail {
  // A bounds change (or any other winner) must not carry a delegation.
  validate_delegation(
    delegation_cert(pool_a),
    delegation_tx(
      Some(other_effect),
      [delegation_effect, pool_a],
      [delegation_cert(pool_a)],
      True,
    ),
  )
}

test treasury_stake_refuses_delegation_without_the_effect_withdrawal() fail {
  validate_delegation(
    delegation_cert(pool_a),
    delegation_tx(
      Some(delegation_effect),
      [delegation_effect, pool_a],
      [delegation_cert(pool_a)],
      False,
    ),
  )
}

test treasury_stake_refuses_delegation_to_another_pool() fail {
  // The certificate cannot pick a target different from the voted commitment.
  validate_delegation(
    delegation_cert(pool_b),
    delegation_tx(
      Some(delegation_effect),
      [delegation_effect, pool_a],
      [delegation_cert(pool_b)],
      True,
    ),
  )
}

test treasury_stake_refuses_a_change_without_a_new_vote() fail {
  // A second delegation to pool B with the poll still committing pool A.
  validate_delegation(
    delegation_cert(pool_b),
    delegation_tx(
      Some(delegation_effect),
      [delegation_effect, pool_a],
      [delegation_cert(pool_b)],
      True,
    ),
  )
}

test treasury_stake_refuses_a_poll_whose_first_option_is_not_the_effect() fail {
  // `am_i_the_winner` reads only the closure declaration; the stake credential
  // must also pin the poll's `results[0]` to the fixed effect.
  validate_delegation(
    delegation_cert(pool_a),
    delegation_tx(
      Some(delegation_effect),
      [other_effect, pool_a],
      [delegation_cert(pool_a)],
      True,
    ),
  )
}

test treasury_stake_refuses_two_delegation_certificates() fail {
  validate_delegation(
    delegation_cert(pool_a),
    delegation_tx(
      Some(delegation_effect),
      [delegation_effect, pool_a],
      [delegation_cert(pool_a), delegation_cert(pool_b)],
      True,
    ),
  )
}

test treasury_stake_refuses_registration_riding_with_a_delegation() fail {
  validate_delegation(
    delegation_cert(pool_a),
    delegation_tx(
      Some(delegation_effect),
      [delegation_effect, pool_a],
      [
        delegation_cert(pool_a),
        RegisterCredential { credential: Script(stake_hash), deposit: Never },
      ],
      True,
    ),
  )
}

test treasury_stake_refuses_delegate_both() fail {
  let cert = DelegateCredential {
    credential: Script(stake_hash),
    delegate: DelegateBoth {
      stake_pool: pool_a,
      delegate_representative: AlwaysAbstain,
    },
  }
  validate_delegation(
    cert,
    delegation_tx(
      Some(delegation_effect),
      [delegation_effect, pool_a],
      [cert],
      True,
    ),
  )
}

test treasury_stake_refuses_vote_delegation() fail {
  let cert = DelegateCredential {
    credential: Script(stake_hash),
    delegate: DelegateVote { delegate_representative: AlwaysAbstain },
  }
  validate_delegation(
    cert,
    delegation_tx(
      Some(delegation_effect),
      [delegation_effect, pool_a],
      [cert],
      True,
    ),
  )
}

test treasury_stake_refuses_a_poll_with_extra_options() fail {
  let cert = delegation_cert(pool_a)
  validate_delegation(
    cert,
    delegation_tx(
      Some(delegation_effect),
      [delegation_effect, pool_a, other_effect],
      [cert],
      True,
    ),
  )
}
