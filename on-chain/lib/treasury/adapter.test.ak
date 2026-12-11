//// Unit tests for the forced-forwarding adapter: a use is admitted only when
//// the delegate registered for the adapter's own hash runs, an unregistered
//// adapter is rejected, and repointing the registry changes which delegate
//// must run.

use aiken/collection/dict.{Dict}
use aiken/crypto.{ScriptHash}
use cardano/address.{Credential, Script, from_script}
use cardano/assets
use cardano/script_context.{ScriptInfo, Spending}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum}
use contracts_library/upgradeability/forward.{validate_forward}

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

const settings_policy =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const settings_name = "settings"

const adapter_hash = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const delegate_hash =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const other_delegate =
  #"99999999999999999999999999999999999999999999999999999999"

/// A second settings instance: another policy, hence another registry.
const decoy_policy = #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

fn ref(index: Int) -> OutputReference {
  OutputReference { transaction_id: tx_id, output_index: index }
}

fn spending(output: OutputReference) -> ScriptInfo {
  Spending { output, datum: None }
}

/// The adapter's own input: `own_script_hash` reads the address of the input
/// referenced by the `Spending` purpose.
fn adapter_input() -> Input {
  let datum: Data = 0
  Input {
    output_reference: ref(0),
    output: Output {
      address: from_script(adapter_hash),
      value: assets.from_lovelace(2_000_000),
      datum: InlineDatum(datum),
      reference_script: None,
    },
  }
}

/// The settings reference input carrying the registry as its `current` value.
fn settings_ref(entries: Pairs<ByteArray, ScriptHash>) -> Input {
  let registry: Dict<ByteArray, ScriptHash> = dict.from_pairs(entries)
  Input {
    output_reference: ref(99),
    output: Output {
      address: from_script(settings_policy),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(settings_policy, settings_name, 1),
      datum: InlineDatum(
        SettingsDatum { current: registry, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

/// A decoy registry instance: a settings UTxO under `decoy_policy` that also
/// maps the adapter, to a delegate the adapter's parameters never name.
fn decoy_ref() -> Input {
  let registry: Dict<ByteArray, ScriptHash> = dict.from_pairs(
    [Pair(adapter_hash, other_delegate)],
  )
  Input {
    output_reference: ref(98),
    output: Output {
      address: from_script(decoy_policy),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(decoy_policy, settings_name, 1),
      datum: InlineDatum(
        SettingsDatum { current: registry, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

fn forward(
  entries: Pairs<ByteArray, ScriptHash>,
  withdrawals: Pairs<Credential, Int>,
) -> Bool {
  forward_against([settings_ref(entries)], withdrawals)
}

/// The same, against a chosen set of settings reference inputs.
fn forward_against(
  refs: List<Input>,
  withdrawals: Pairs<Credential, Int>,
) -> Bool {
  validate_forward(
    settings_policy,
    settings_name,
    spending(ref(0)),
    Transaction {
      ..placeholder,
      inputs: [adapter_input()],
      reference_inputs: refs,
      withdrawals,
    },
  )
}

test adapter_forwards_when_the_registered_delegate_runs() {
  forward([Pair(adapter_hash, delegate_hash)], [Pair(Script(delegate_hash), 0)])
}

test adapter_rejects_an_unregistered_own_hash() fail {
  forward(
    [Pair(other_delegate, delegate_hash)],
    [Pair(Script(delegate_hash), 0)],
  )
}

test adapter_rejects_when_the_delegate_does_not_run() {
  !forward([Pair(adapter_hash, delegate_hash)], [])
}

test adapter_rejects_when_another_script_runs() {
  !forward(
    [Pair(adapter_hash, delegate_hash)],
    [Pair(Script(other_delegate), 0)],
  )
}

/// Repointing the registry changes which delegate must run — the whole point
/// of the adapter, and it moves no UTxO.
test repointing_changes_which_delegate_must_run() {
  and {
    forward(
      [Pair(adapter_hash, delegate_hash)],
      [Pair(Script(delegate_hash), 0)],
    ),
    forward(
      [Pair(adapter_hash, other_delegate)],
      [Pair(Script(other_delegate), 0)],
    ),
    !forward(
      [Pair(adapter_hash, other_delegate)],
      [Pair(Script(delegate_hash), 0)],
    ),
  }
}

// ------------------------------------------------- what the rule does not cover

test the_forwarder_admits_a_spend_when_the_registered_delegate_runs_even_if_that_delegate_validates_nothing() {
  // The predicate's entire content is "the registered delegate's withdraw-0 is
  // present". This spends the adapter's own UTxO with nothing continuing it, no
  // mint, no signature and no redeemer inspected, and a *zero* withdrawal: the
  // delegate is admitted on presence alone. That is the library's documented
  // caveat, and why registering a delegate is a governance act.
  validate_forward(
    settings_policy,
    settings_name,
    spending(ref(0)),
    Transaction {
      ..placeholder,
      inputs: [adapter_input()],
      outputs: [],
      reference_inputs: [settings_ref([Pair(adapter_hash, delegate_hash)])],
      withdrawals: [Pair(Script(delegate_hash), 0)],
    },
  )
}

test a_second_registry_instance_mapping_the_adapter_does_not_govern_it() {
  // The adapter reads the registry from the settings UTxO its parameters
  // identify - `settings_policy` / `settings_name`. A second instance, under
  // another policy, maps the adapter to a different delegate: it neither admits
  // a use nor blocks one. The decoy is listed first, so the read must key on
  // the policy rather than take the first settings-shaped input it sees.
  let refs = [decoy_ref(), settings_ref([Pair(adapter_hash, delegate_hash)])]
  and {
    forward_against(refs, [Pair(Script(delegate_hash), 0)]),
    !forward_against(refs, [Pair(Script(other_delegate), 0)]),
  }
}

test an_adapter_registered_for_itself_is_admitted_by_its_own_withdrawal() {
  // Registering the adapter for itself makes the withdrawal that *is* the
  // adapter running into its own delegate: the spend is admitted because
  // `Script(adapter_hash)` appears among the withdrawals, with no independent
  // script having validated anything. Our validator header warns never to do
  // this; another script's withdrawal is not accepted in its place.
  and {
    forward([Pair(adapter_hash, adapter_hash)], [Pair(Script(adapter_hash), 0)]),
    !forward(
      [Pair(adapter_hash, adapter_hash)],
      [Pair(Script(delegate_hash), 0)],
    ),
  }
}
