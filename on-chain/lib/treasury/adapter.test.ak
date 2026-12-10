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

const adapter_hash =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const delegate_hash =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const other_delegate =
  #"99999999999999999999999999999999999999999999999999999999"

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

fn forward(
  entries: Pairs<ByteArray, ScriptHash>,
  withdrawals: Pairs<Credential, Int>,
) -> Bool {
  validate_forward(
    settings_policy,
    settings_name,
    spending(ref(0)),
    Transaction {
      ..placeholder,
      inputs: [adapter_input()],
      reference_inputs: [settings_ref(entries)],
      withdrawals,
    },
  )
}

test adapter_forwards_when_the_registered_delegate_runs() {
  forward([Pair(adapter_hash, delegate_hash)], [Pair(Script(delegate_hash), 0)])
}

test adapter_rejects_an_unregistered_own_hash() fail {
  forward([Pair(other_delegate, delegate_hash)], [Pair(Script(delegate_hash), 0)])
}

test adapter_rejects_when_the_delegate_does_not_run() {
  !forward([Pair(adapter_hash, delegate_hash)], [])
}

test adapter_rejects_when_another_script_runs() {
  !forward([Pair(adapter_hash, delegate_hash)], [Pair(Script(other_delegate), 0)])
}

/// Repointing the registry changes which delegate must run — the whole point
/// of the adapter, and it moves no UTxO.
test repointing_changes_which_delegate_must_run() {
  and {
    forward([Pair(adapter_hash, delegate_hash)], [Pair(Script(delegate_hash), 0)]),
    forward([Pair(adapter_hash, other_delegate)], [Pair(Script(other_delegate), 0)]),
    !forward([Pair(adapter_hash, other_delegate)], [Pair(Script(delegate_hash), 0)]),
  }
}
