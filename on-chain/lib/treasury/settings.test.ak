//// Tests for the treasury settings predicate, and scenario tests for the
//// spend paths the validator actually runs.
////
//// The predicate is asserted directly: a sane policy is admissible; a
//// zero-second delay, a sub-floor delay, a negative fee rate and an
//// out-of-band fee rate are not. The scenario tests below build full
//// transactions - the settings UTxO carrying an inline datum, its
//// continuation, the redeemer, the validity range, the signatories - and call
//// the same library function the validator calls
//// (`contracts_library/settings/reference`), so the fork's deltas are
//// exercised as they run on chain: the timelock lives in the *datum* (there is
//// no delay parameter to read), the predicate gates a *continuation* as well
//// as a hand-built value, and `Close` is refused outright.
////
//// See `openspec/changes/bounded-liquidity-dao` (capability
//// `bounded-treasury`).

use aiken/collection/list
use aiken/interval
use cardano/address.{VerificationKey, from_script}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{Apply, Close, Propose, SettingsDatum}
use treasury/settings.{
  FeeTerms, TreasurySettings, max_fee_bps, min_apply_delay, validate_datum,
  validate_spend,
}

const vk = #"22222222222222222222222222222222222222222222222222222222"

fn terms(apply_delay: Int) -> TreasurySettings {
  TreasurySettings {
    apply_delay,
    fee: FeeTerms { beneficiary: VerificationKey(vk), rate_bps: 500 },
  }
}

fn sane() -> TreasurySettings {
  terms(min_apply_delay)
}

// ------------------------------------------------------------- the predicate

fn admissible(settings: TreasurySettings) -> Bool {
  let data: Data = settings
  validate_datum(data)
}

test accepts_a_sane_policy() {
  admissible(sane())
}

test accepts_a_longer_delay() {
  admissible(terms(min_apply_delay * 10))
}

test rejects_a_zero_second_delay() {
  !admissible(terms(0))
}

test rejects_a_sub_floor_delay() {
  !admissible(terms(min_apply_delay - 1))
}

test accepts_a_zero_rate() {
  admissible(
    TreasurySettings { ..sane(), fee: FeeTerms { ..sane().fee, rate_bps: 0 } },
  )
}

test accepts_the_max_rate() {
  admissible(
    TreasurySettings {
      ..sane(),
      fee: FeeTerms { ..sane().fee, rate_bps: max_fee_bps },
    },
  )
}

test rejects_a_negative_rate() {
  !admissible(
    TreasurySettings { ..sane(), fee: FeeTerms { ..sane().fee, rate_bps: -1 } },
  )
}

test rejects_an_out_of_band_rate() {
  !admissible(
    TreasurySettings {
      ..sane(),
      fee: FeeTerms { ..sane().fee, rate_bps: max_fee_bps + 1 },
    },
  )
}

// ------------------------------------------------------------------ fixtures

const settings_policy =
  #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const proposer = #"11111111111111111111111111111111111111111111111111111111"

const applier = #"22222222222222222222222222222222222222222222222222222222"

const token = "settings"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

/// The validity range the propose fixtures are bounded to,
/// `[now, now + window]`: `validate_propose` anchors the queued time to the
/// range's *upper* bound.
const now = 1_000

const window = 1_000

const upper = now + window

/// The `next_apply` the pending proposal carries.
const queued_at = 1_000

/// The delay the instance's *datum* declares - three times the floor. A
/// proposal that only cleared `min_apply_delay` does not clear this, so a
/// passing `Propose` is evidence that the delay is read from the datum and
/// neither from a deployment parameter nor from the floor constant.
fn policy_delay() -> Int {
  min_apply_delay * 3
}

fn as_data(settings: TreasurySettings) -> Data {
  let d: Data = settings
  d
}

/// The instance's active policy, as its datum carries it.
fn current() -> Data {
  as_data(terms(policy_delay()))
}

/// A value the predicate admits: the floor delay with a sane fee.
fn candidate() -> Data {
  as_data(terms(min_apply_delay))
}

/// The instance's datum: `current` active, nothing pending.
fn instance() -> SettingsDatum {
  SettingsDatum { current: current(), next: None, next_apply: None }
}

/// A pending proposal: `candidate()` queued for `queued_at`.
fn pending() -> SettingsDatum {
  SettingsDatum {
    current: current(),
    next: Some(candidate()),
    next_apply: Some(queued_at),
  }
}

/// The datum a completed `Apply` writes.
fn applied() -> SettingsDatum {
  SettingsDatum { current: candidate(), next: None, next_apply: None }
}

fn ref(index: Int) -> OutputReference {
  OutputReference { transaction_id: tx_id, output_index: index }
}

/// The settings UTxO itself: the one-shot NFT under the instance's own policy,
/// at the instance's own script address, carrying an inline datum.
fn settings_out(datum: SettingsDatum) -> Output {
  Output {
    address: from_script(settings_policy),
    value: assets.from_lovelace(2_000_000)
      |> assets.add(settings_policy, token, 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn settings_in(datum: SettingsDatum) -> Input {
  Input { output_reference: ref(0), output: settings_out(datum) }
}

/// A spend of the settings UTxO at `ref(0)` writing the continuation at output
/// `0`, with the validity range bounded to `[at, at + window]`.
fn spend_tx(
  input_datum: SettingsDatum,
  output_datum: SettingsDatum,
  at: Int,
  signers: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [settings_in(input_datum)],
    outputs: [settings_out(output_datum)],
    validity_range: interval.between(at, at + window),
    extra_signatories: signers,
  }
}

/// The `Propose` fixture: `queued` written over the live instance.
fn propose_tx(input_datum: SettingsDatum, queued: SettingsDatum) -> Transaction {
  spend_tx(input_datum, queued, now, [proposer])
}

/// Enact `Propose` over the live instance with `queued` as the continuation.
fn propose_output(queued: SettingsDatum) -> Bool {
  validate_spend(
    VerificationKey(proposer),
    VerificationKey(applier),
    Some(instance()),
    Propose { out_ix: 0 },
    ref(0),
    propose_tx(instance(), queued),
  )
}

/// Propose installing `next`, queued behind the current datum's delay.
fn propose(next: Data) -> Bool {
  propose_output(
    SettingsDatum {
      current: current(),
      next: Some(next),
      next_apply: Some(upper + policy_delay()),
    },
  )
}

/// The continuation the transaction wrote at `out_ix`, read back as a datum.
fn continuation(tx: Transaction, out_ix: Int) -> SettingsDatum {
  expect Some(output) = list.at(tx.outputs, out_ix)
  expect InlineDatum(datum) = output.datum
  expect settings: SettingsDatum = datum
  settings
}

/// The transaction a legitimate `Close` would be: the settings UTxO is spent,
/// its one-shot NFT burned, and `apply_auth` is present. A fork that trusted
/// the library's `Close` rule would accept exactly this.
fn close_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [settings_in(instance())],
    outputs: [],
    mint: assets.from_asset(settings_policy, token, -1),
    validity_range: interval.between(now, now + window),
    extra_signatories: [applier],
  }
}

fn apply_tx(
  input_datum: SettingsDatum,
  output_datum: SettingsDatum,
  at: Int,
) -> Transaction {
  spend_tx(input_datum, output_datum, at, [applier])
}

// -------------------------------------------------------------- the spend paths

/// `Propose` queues the candidate behind the delay the *current datum*
/// declares - the fork's whole point - and leaves `current` untouched. The
/// instance declares three times the floor, so the same queue booked one
/// millisecond earlier is refused even though it clears the floor by minutes.
test propose_queues_behind_the_datum_delay() {
  let queued = SettingsDatum {
    current: current(),
    next: Some(candidate()),
    next_apply: Some(upper + policy_delay()),
  }
  let tx = propose_tx(instance(), queued)
  let written = continuation(tx, 0)
  propose_output(queued) && written.current == current() && written.next == Some(
    candidate(),
  ) && written.next_apply == Some(upper + policy_delay()) && !propose_output(
    SettingsDatum { ..queued, next_apply: Some(upper + policy_delay() - 1) },
  )
}

/// The timelock in a real context: a pending proposal applied at its
/// `next_apply` is accepted, and the same apply one millisecond earlier is
/// refused.
test apply_after_the_delay_is_accepted() {
  validate_spend(
    VerificationKey(proposer),
    VerificationKey(applier),
    Some(pending()),
    Apply { out_ix: 0 },
    ref(0),
    apply_tx(pending(), applied(), queued_at),
  )
}

test apply_before_the_delay_is_refused() {
  !validate_spend(
    VerificationKey(proposer),
    VerificationKey(applier),
    Some(pending()),
    Apply { out_ix: 0 },
    ref(0),
    apply_tx(pending(), applied(), queued_at - 1),
  )
}

/// Closing a settings instance burns its one-shot NFT and permanently bricks
/// every consumer - the wallet's bounds, the upgradeability registry, every
/// forwarder - so the fork refuses it outright. The fixture is a live close
/// (the settings UTxO spent, the NFT burned, `apply_auth` present), so the
/// refusal is the `Close` arm's and not a malformed transaction's.
test close_is_refused_in_a_live_context() fail {
  validate_spend(
    VerificationKey(proposer),
    VerificationKey(applier),
    Some(instance()),
    Close,
    ref(0),
    close_tx(),
  )
}

/// The predicate gates *governance*, not just a hand-built value: a `Propose`
/// that would install a zero delay is refused, so a governed change can never
/// make the policy degenerate.
test a_propose_installing_a_zero_delay_datum_is_refused() {
  !propose(as_data(terms(0)))
}

test a_propose_installing_an_over_rate_fee_datum_is_refused() {
  !propose(
    as_data(
      TreasurySettings {
        apply_delay: min_apply_delay,
        fee: FeeTerms {
          beneficiary: VerificationKey(vk),
          rate_bps: max_fee_bps + 1,
        },
      },
    ),
  )
}
