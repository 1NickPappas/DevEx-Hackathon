//// Tests for the registry's datum policy, and scenario tests for the spend
//// paths that run on chain.
////
//// A malformed registry is refused by **failing**, not by returning `False`:
//// `registry.decode_registry` casts the value with `expect`. Both refuse the
//// transaction - the library's `validate_apply` ANDs the predicate's result, so
//// a failure and a `False` are the same outcome - which is why the reject cases
//// are `fail` tests. Every reject case is paired with an accept case built by
//// the same helper, so a rejection is attributable to the shape under test
//// rather than to a broken fixture.
////
//// The scenario tests build full transactions (the settings UTxO carrying an
//// inline registry datum, its continuation, the redeemer, the validity range,
//// the signatories) and call the same library function the validator calls, so
//// the fork's deltas are exercised as they run on chain: the timelock is a
//// deployment **parameter** - a governed `Apply` can never shorten it - and the
//// predicate gates a *continuation* as well as a hand-built value.
////
//// See `openspec/changes/bounded-liquidity-dao` (capabilities
//// `upgradeability`, `bounded-treasury`).

use aiken/builtin.{b_data, i_data, map_data}
use aiken/collection/list
use aiken/interval
use cardano/address.{VerificationKey, from_script}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{Apply, Close, Propose, SettingsDatum}
use treasury/registry_settings.{
  min_apply_delay, validate_datum, validate_deployment, validate_spend,
}

const adapter = #"11111111111111111111111111111111111111111111111111111111"

const v1 = #"22222222222222222222222222222222222222222222222222222222"

const v2 = #"33333333333333333333333333333333333333333333333333333333"

/// One registry entry, as the `Propose` value would carry it.
fn entry(key: ByteArray, value: ByteArray) -> Pair<Data, Data> {
  Pair(b_data(key), b_data(value))
}

/// A registry value in its on-chain `Data` form.
fn registry(entries: List<Pair<Data, Data>>) -> Data {
  map_data(entries)
}

test accepts_a_registry_mapping_one_adapter() {
  validate_datum(registry([entry(adapter, v1)]))
}

/// A registry is *born* empty - delegates are registered afterwards - and
/// unregistering is a legitimate act. An empty map makes forwarders refuse
/// rather than break, so it must be admissible.
test accepts_an_empty_registry() {
  validate_datum(registry([]))
}

test accepts_keys_in_ascending_order() {
  validate_datum(registry([entry(adapter, v2), entry(v1, v2)]))
}

/// `decode_registry` requires strictly ascending keys so decoding is one pass
/// and duplicate entries cannot be ambiguous.
test rejects_keys_out_of_order() fail {
  validate_datum(registry([entry(v1, v2), entry(adapter, v2)]))
}

test rejects_duplicate_keys() fail {
  validate_datum(registry([entry(adapter, v1), entry(adapter, v2)]))
}

/// The delegate a lookup returns must be usable as a script hash.
test rejects_a_delegate_that_is_not_a_28_byte_hash() fail {
  validate_datum(registry([entry(adapter, #"2244")]))
}

/// A lookup is by `own_hash`, so a key that is not a 28-byte hash can never
/// resolve. Unlike the cases above this one is *ours*, not the decoder's - it
/// returns `False` rather than failing, so it is asserted as such.
test rejects_a_key_that_is_not_a_28_byte_hash() {
  !validate_datum(registry([entry(#"2244", v1)]))
}

test rejects_a_value_that_is_not_a_map_at_all() fail {
  validate_datum(i_data(0))
}

test accepts_the_floor_delay() {
  validate_deployment(min_apply_delay)
}

test rejects_a_sub_floor_delay() {
  !validate_deployment(min_apply_delay - 1)
}

// ------------------------------------------------------------------ fixtures

const registry_policy =
  #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const proposer = #"44444444444444444444444444444444444444444444444444444444"

const applier = #"55555555555555555555555555555555555555555555555555555555"

const token = "settings"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

/// The deployment's timelock - a **parameter**, deliberately above the floor.
/// A proposal that only cleared `min_apply_delay` does not clear this, so a
/// passing `Propose` is evidence that the queue is anchored to the parameter,
/// which no governed `Apply` can shorten.
const apply_delay = min_apply_delay * 2

/// The validity range the propose fixtures are bounded to,
/// `[now, now + window]`: `validate_propose` anchors the queued time to the
/// range's *upper* bound.
const now = 1_000

const window = 1_000

const upper = now + window

/// The `next_apply` the pending proposal carries.
const queued_at = 1_000

/// The instance's active registry, as its datum carries it.
fn current() -> Data {
  registry([entry(adapter, v1)])
}

/// A registry value the predicate admits, different from `current()`.
fn candidate() -> Data {
  registry([entry(adapter, v2)])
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
    address: from_script(registry_policy),
    value: assets.from_lovelace(2_000_000)
      |> assets.add(registry_policy, token, 1),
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
    apply_delay,
    Some(instance()),
    Propose { out_ix: 0 },
    ref(0),
    propose_tx(instance(), queued),
  )
}

/// Propose installing `next`, queued behind the deployment's parameter.
fn propose(next: Data) -> Bool {
  propose_output(
    SettingsDatum {
      current: current(),
      next: Some(next),
      next_apply: Some(upper + apply_delay),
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
    mint: assets.from_asset(registry_policy, token, -1),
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

/// `Propose` queues the candidate behind the deployment's parameter - there is
/// nowhere in the datum to carry a delay - and leaves `current` untouched. The
/// parameter is twice the floor, so the same queue booked one millisecond
/// earlier is refused: a governed `Apply` has no way to shorten the timelock.
test propose_queues_behind_the_deployment_parameter() {
  let queued = SettingsDatum {
    current: current(),
    next: Some(candidate()),
    next_apply: Some(upper + apply_delay),
  }
  let tx = propose_tx(instance(), queued)
  let written = continuation(tx, 0)
  propose_output(queued) && written.current == current() && written.next == Some(
    candidate(),
  ) && written.next_apply == Some(upper + apply_delay) && !propose_output(
    SettingsDatum { ..queued, next_apply: Some(upper + apply_delay - 1) },
  )
}

/// The timelock in a real context: a pending proposal applied at its
/// `next_apply` is accepted, and the same apply one millisecond earlier is
/// refused.
test apply_after_it_is_accepted() {
  validate_spend(
    VerificationKey(proposer),
    VerificationKey(applier),
    apply_delay,
    Some(pending()),
    Apply { out_ix: 0 },
    ref(0),
    apply_tx(pending(), applied(), queued_at),
  )
}

test apply_before_the_parameter_delay_is_refused() {
  !validate_spend(
    VerificationKey(proposer),
    VerificationKey(applier),
    apply_delay,
    Some(pending()),
    Apply { out_ix: 0 },
    ref(0),
    apply_tx(pending(), applied(), queued_at - 1),
  )
}

/// Closing a registry burns its one-shot NFT, after which no forwarder can read
/// a delegate ever again. The fixture is a live close (the settings UTxO spent,
/// the NFT burned, `apply_auth` present), so the refusal is the `Close` arm's
/// and not a malformed transaction's.
test close_is_refused_in_a_live_context() fail {
  validate_spend(
    VerificationKey(proposer),
    VerificationKey(applier),
    apply_delay,
    Some(instance()),
    Close,
    ref(0),
    close_tx(),
  )
}

// ------------------------------------------------- the predicate as a gate

/// The predicate gates *governance*: a `Propose` whose continuation is not a
/// registry in the shape consumers decode is refused, so a governed change can
/// never install a value every forwarder would then fail to read.
test a_propose_installing_a_non_map_next_is_refused() fail {
  propose(i_data(0))
}

test a_propose_installing_a_map_with_a_short_key_is_refused() {
  !propose(registry([entry(#"2244", v1)]))
}

test a_map_naming_a_non_28_byte_delegate_cannot_be_installed() fail {
  propose(registry([entry(adapter, #"2244")]))
}
