//// Treasury — a stateful, **per-asset** epoch spending-limit withdrawal script.
////
//// Fork of the library's `lovelace_spending_period_limit_logic` (Blueprint B,
//// capability `bounded-treasury`): the reference script caps **lovelace**, but
//// the treasury is multi-token, so this one caps a named native asset keyed on
//// policy id + asset name. Every other rule is identical, including the
//// fixed-grid `[start, end)` periods that keep the window from slipping.
////
//// Like the reference, it is a delegated withdraw-0 script carrying mutable
//// state (the current period boundary and the amount spent so far) in the
//// wallet datum's `spenders` map, keyed by the script's own hash.

use aiken/collection/list
use aiken/crypto.{ScriptHash}
use aiken/interval.{Finite}
use cardano/address.{Credential}
use cardano/assets.{AssetName, PolicyId, quantity_of}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/checks.{sum_at_credential}
use contracts_library/smart_wallet/withdrawal

/// Mutable state: `period` is the end (POSIX ms) of the charged period, a fixed
/// multiple of the script's `interval`; `0` means no period has started yet.
/// `acc_spend` is the asset quantity spent so far in that period.
pub type AssetPeriodState {
  period: Int,
  acc_spend: Int,
}

/// The initial state a wallet must store when adding this script: no period
/// started and nothing spent.
pub fn initial_state_valid(data: Data) -> Bool {
  expect state: AssetPeriodState = data
  and {
    state.period == 0,
    state.acc_spend == 0,
  }
}

/// Whether the script parameters are usable: a positive period length and a
/// non-negative budget.
pub fn params_valid(interval: Int, max_spend: Int) -> Bool {
  interval > 0 && max_spend >= 0
}

/// Validate one `Spend`: both validity bounds must be finite and lie in the
/// same `[start, end)` period, so the charged period contains the transaction's
/// whole validity interval. Within the stored period the outflow accumulates; a
/// later period rolls over; a historical period is rejected. Reads the current
/// state from the wallet input datum and the next state from the wallet output
/// datum, so the transition is enforced end-to-end by this script.
///
/// The measured outflow is the net quantity of `(policy, asset_name)` at the
/// wallet — not lovelace.
///
/// > [!WARNING]
/// > Both validity bounds must be **finite**, `wallet` must be a `Script`
/// > credential, and the transaction must carry an NFT-bearing wallet input
/// > **and** output whose `spenders` map lists `own_hash` with an
/// > `AssetPeriodState`; otherwise the transaction **fails**.
pub fn validate_withdraw(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  own_hash: ScriptHash,
  interval: Int,
  policy: PolicyId,
  asset_name: AssetName,
  max_spend: Int,
) -> Bool {
  expect Finite(lower) = self.validity_range.lower_bound.bound_type
  expect Finite(upper) = self.validity_range.upper_bound.bound_type
  expect current: AssetPeriodState = withdrawal.own_withdrawal_data_in(
    self,
    wallet,
    wallet_token_name,
    own_hash,
  )
  expect next: AssetPeriodState = withdrawal.own_withdrawal_data(
    self,
    wallet,
    wallet_token_name,
    own_hash,
  )
  if params_valid(interval, max_spend) {
    let tx_spend = net_outflow(
      self,
      wallet,
      wallet_token_name,
      policy,
      asset_name,
    )
    let period = period_end(lower, interval)
    let same_period = if self.validity_range.upper_bound.is_inclusive {
      upper < period
    } else {
      upper <= period
    }
    let same_as_current = current.period == period
    let within_cap = if same_as_current {
      current.acc_spend + tx_spend <= max_spend
    } else {
      tx_spend <= max_spend
    }
    let expected_acc = if same_as_current {
      current.acc_spend + tx_spend
    } else {
      tx_spend
    }
    and {
      same_period,
      period > 0,
      period >= current.period,
      within_cap,
      next.period == period,
      next.acc_spend == expected_acc,
    }
  } else {
    False
  }
}

/// The end of the `[start, end)` period containing `time`: the next multiple of
/// `interval` strictly greater than `time`.
fn period_end(time: Int, interval: Int) -> Int {
  ( time / interval + 1 ) * interval
}

/// Net outflow of `(policy, asset_name)` at the wallet: the summed quantity
/// across the NFT-bearing UTxOs sitting at `wallet`, inputs minus outputs.
fn net_outflow(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  policy: PolicyId,
  asset_name: AssetName,
) -> Int {
  let input = sum_at_credential(
    list.map(self.inputs, fn(input) { input.output }),
    wallet,
    wallet_token_name,
  )
  let output = sum_at_credential(self.outputs, wallet, wallet_token_name)
  quantity_of(input, policy, asset_name) - quantity_of(
    output,
    policy,
    asset_name,
  )
}
