//// Unit tests for the venue module: the allow-list's shape, the funding rule
//// (funding a venue returns its position to the adapter, labelled) and the
//// custody rule (a position may only reach the treasury's own wallet, the
//// adapter, or an allow-listed venue).
////
//// Every refusal below is the accepted transaction with exactly one field
//// changed, so a rejection is attributable to that field and not to a
//// malformed fixture.

use aiken/crypto.{ScriptHash}
use cardano/address.{Script, from_script, from_verification_key}
use cardano/assets.{Assets, PolicyId}
use cardano/transaction.{
  Datum, InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
  placeholder,
}
use contracts_library/upgradeability/delegate.{Delegated}
use treasury/venue.{
  Dex, Lending, PositionDatum, Venue, VenueKind, validate_funding,
  validate_position_spend, venues_valid,
}

const adapter = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const pool = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const lp_policy = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const wallet = #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const other_pool = #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const other_policy = #"ffffffffffffffffffffffffffffffffffffffffffffffffffffffff"

const operator = #"11111111111111111111111111111111111111111111111111111111"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

fn ada(amount: Int) -> Assets {
  assets.from_lovelace(amount)
}

fn lp(amount: Int) -> Assets {
  assets.from_asset(lp_policy, "LP", amount)
}

fn dex(script: ByteArray, position_policy: PolicyId) -> Venue {
  Venue { script, position_policy, kind: Dex }
}

fn venue() -> Venue {
  dex(pool, lp_policy)
}

fn at_script(script: ByteArray, value: Assets, datum: Datum) -> Output {
  Output { address: from_script(script), value, datum, reference_script: None }
}

fn at_key(key: ByteArray, value: Assets) -> Output {
  Output {
    address: from_verification_key(key),
    value,
    datum: NoDatum,
    reference_script: None,
  }
}

/// The venue's pool output: the treasury's value at the venue.
fn pool_output(value: Assets) -> Output {
  at_script(pool, value, NoDatum)
}

/// An adapter output carrying a position, labelled with `venue`.
fn position_output(
  value: Assets,
  held: ScriptHash,
  position: PolicyId,
  kind: VenueKind,
) -> Output {
  at_script(
    adapter,
    value,
    InlineDatum(PositionDatum { venue: held, position, kind, opened_at: 1_000 }),
  )
}

/// The position this venue hands back, labelled.
fn returned_position() -> Output {
  position_output(lp(100), pool, lp_policy, Dex)
}

/// A wallet output: value coming home to the treasury.
fn wallet_output(value: Assets) -> Output {
  at_script(wallet, value, NoDatum)
}

fn funding(outputs: List<Output>) -> Bool {
  validate_funding(Transaction { ..placeholder, outputs }, adapter, [venue()])
}

fn custody(outputs: List<Output>, items: Delegated) -> Bool {
  validate_position_spend(
    Transaction { ..placeholder, outputs },
    Script(wallet),
    adapter,
    [venue()],
    items,
  )
}

fn adapter_input() -> Input {
  Input {
    output_reference: OutputReference { transaction_id: tx_id, output_index: 0 },
    output: returned_position(),
  }
}

/// A delegate that saw one adapter UTxO spent and nothing else.
fn spends_only() -> Delegated {
  Delegated {
    inputs: [adapter_input()],
    mints: [],
    withdrawals: [],
    certificates: [],
    votes: [],
  }
}

// ------------------------------------------------------- the allow-list's shape

test an_allow_list_with_one_well_formed_venue_is_valid() {
  venues_valid([venue()], adapter)
}

test an_empty_allow_list_is_valid_it_permits_nothing() {
  venues_valid([], adapter)
}

test a_venue_with_no_position_policy_is_rejected() {
  !venues_valid([dex(pool, #"")], adapter)
}

test a_venue_that_claims_the_adapter_is_rejected() {
  !venues_valid([dex(adapter, lp_policy)], adapter)
}

test a_venue_listed_twice_is_rejected() {
  !venues_valid([venue(), venue()], adapter)
}

test two_distinct_venues_are_valid() {
  venues_valid([venue(), dex(other_pool, other_policy)], adapter)
}

// ------------------------------------------------------------- the funding rule

/// A label may not claim a kind the allow-list does not: the venue is listed
/// as a lending market, and the position insists it is a DEX pool. The rule
/// returns false rather than failing, because the datum decodes and the label
/// simply is not one this deployment recognises.
test a_label_claiming_the_wrong_kind_rejects() {
  !validate_funding(
    Transaction {
      ..placeholder,
      outputs: [
        pool_output(ada(40_000_000)),
        at_script(
          adapter,
          lp(100),
          InlineDatum(
            PositionDatum {
              venue: pool,
              position: lp_policy,
              kind: Dex,
              opened_at: 1_000,
            },
          ),
        ),
      ],
    },
    adapter,
    [Venue { script: pool, position_policy: lp_policy, kind: Lending }],
  )
}

test funding_a_venue_with_the_position_returned_accepts() {
  funding([pool_output(ada(40_000_000)), returned_position()])
}

test funding_a_venue_with_no_position_at_the_adapter_fails() fail {
  // `position_returned` fails the transaction outright: an adapter that exists
  // but received nothing is not "a position we cannot see", it is no position.
  validate_funding(
    Transaction { ..placeholder, outputs: [pool_output(ada(40_000_000))] },
    adapter,
    [venue()],
  )
}

test funding_a_venue_with_an_unlabelled_adapter_output_fails() fail {
  validate_funding(
    Transaction {
      ..placeholder,
      outputs: [
        pool_output(ada(40_000_000)),
        at_script(adapter, lp(100), NoDatum),
      ],
    },
    adapter,
    [venue()],
  )
}

test funding_a_venue_with_the_position_at_a_key_address_rejects() fail {
  // The position landed at a key address, so there is no adapter output at
  // all: `position_returned` fails rather than returning false, and the
  // transaction is refused either way.
  funding([pool_output(ada(40_000_000)), at_key(operator, lp(100))])
}

test funding_a_venue_with_the_venue_asset_missing_rejects() {
  // The position is labelled, but the value carries none of the venue's
  // position asset: the label alone is not a position.
  !funding(
    [
      pool_output(ada(40_000_000)),
      position_output(ada(2_000_000), pool, lp_policy, Dex),
    ],
  )
}

test funding_a_venue_with_a_label_naming_another_venue_rejects() {
  !funding(
    [
      pool_output(ada(40_000_000)),
      position_output(lp(100), other_pool, lp_policy, Dex),
    ],
  )
}

test a_spend_that_touches_no_venue_accepts() {
  // The rule is conditional, so it composes with the treasury's other flows:
  // an ordinary spend is this bound's business only when a venue is paid.
  funding([at_key(operator, ada(5_000_000))])
}

test funding_one_venue_does_not_demand_anothers_position() {
  // Both are allow-listed; only the first is funded.
  validate_funding(
    Transaction {
      ..placeholder,
      outputs: [pool_output(ada(40_000_000)), returned_position()],
    },
    adapter,
    [venue(), dex(other_pool, other_policy)],
  )
}

test funding_an_unapproved_venue_is_the_recipient_allow_lists_business() {
  // This bound only knows the venues it was deployed with, so value sent to a
  // script that is not on the list is invisible to it. Refusing that is the
  // wallet's recipient allow-list bound's job, and the adapter delegate's for
  // positions — stated here so the boundary is pinned, not assumed.
  funding([at_script(other_pool, ada(40_000_000), NoDatum)])
}

// ------------------------------------------------------------- the custody rule

test a_position_returning_to_the_wallet_accepts() {
  custody([wallet_output(lp(100))], spends_only())
}

test a_position_staying_at_the_adapter_accepts() {
  custody([returned_position()], spends_only())
}

test a_position_sent_to_an_allow_listed_venue_accepts() {
  // Redeploying into the same venue: the LP goes back to the venue's script.
  custody([pool_output(lp(100))], spends_only())
}

test a_position_sent_to_a_key_address_rejects() {
  // The headline invariant: no operator, signer or script can take custody.
  !custody([at_key(operator, lp(100))], spends_only())
}

test a_position_sent_to_an_unapproved_script_rejects() {
  !custody([at_script(other_pool, lp(100), NoDatum)], spends_only())
}

test an_adapter_output_that_lost_its_label_fails() fail {
  custody([at_script(adapter, lp(100), NoDatum)], spends_only())
}

test a_delegated_mint_rejects() {
  // The forwarder admits a mint once this script runs, so a mint under a
  // forwarded policy must be refused rather than ignored.
  !custody(
    [wallet_output(lp(100))],
    Delegated { ..spends_only(), mints: [adapter] },
  )
}

test a_delegated_withdrawal_rejects() {
  !custody(
    [wallet_output(lp(100))],
    Delegated { ..spends_only(), withdrawals: [Script(adapter)] },
  )
}

test no_delegated_input_rejects() {
  // `delegated_to` guarantees something is delegated; this pins that the rule
  // still refuses when that something is not a spend.
  !custody(
    [wallet_output(lp(100))],
    Delegated { ..spends_only(), inputs: [], mints: [adapter] },
  )
}

test a_lending_receipt_returns_like_an_lp_token() {
  let lending = Venue {
    script: other_pool,
    position_policy: other_policy,
    kind: Lending,
  }
  and {
    venues_valid([venue(), lending], adapter),
    validate_funding(
      Transaction {
        ..placeholder,
        outputs: [
          at_script(other_pool, ada(10_000_000), NoDatum),
          position_output(
            assets.from_asset(other_policy, "receipt", 1),
            other_pool,
            other_policy,
            Lending,
          ),
        ],
      },
      adapter,
      [venue(), lending],
    ),
  }
}

test the_same_venue_serves_both_directions() {
  // The venue that receives value is the venue whose position comes back, and
  // the same list governs what may later leave the adapter.
  let venues = [venue()]
  and {
    validate_funding(
      Transaction {
        ..placeholder,
        outputs: [pool_output(ada(40_000_000)), returned_position()],
      },
      adapter,
      venues,
    ),
    validate_position_spend(
      Transaction { ..placeholder, outputs: [pool_output(lp(100))] },
      Script(wallet),
      adapter,
      venues,
      spends_only(),
    ),
  }
}
