//// The venue module's end-to-end lifecycle, walked at the validator level: the
//// launch (the deployment's settings policy is admissible and its venue
//// allow-list is well formed), the wallet funding an allow-listed venue and
//// the venue's position returning, that position being spent again — redeemed
//// to the treasury's own wallet and redeployed to the venue — and the refusals
//// beside each step.
////
//// This is the on-chain twin of the off-chain end-to-end run
//// (`off-chain/tests/e2e/full-flow.test.ts` over the `venue-*` stages of
//// `off-chain/scripts/venue/sundae.ts`). There the steps are real transactions
//// against a Yaci devnet; here they are the same steps handed to the same rules
//// as `Transaction` values, so a rule that admits a step the off-chain flow
//// cannot produce — or refuses one it must — is caught without a chain.
////
//// Fixtures live in `treasury/fixtures.ak` and are shared with
//// `venue.test.ak`, which exercises each rule in isolation. Every refusal here
//// is the accepted spend with exactly one field changed, so it is attributable
//// to that field.
////
//// Layout. One composite test walks the whole lifecycle in order; the
//// refusals follow it. Aiken's test blocks cannot assert a failure inside a
//// test that has to pass, so the refusals whose rule *fails the transaction*
//// are pinned by `fail` twins built from the very same fixture, and the one
//// whose rule returns `false` is asserted directly.

use aiken/builtin.{b_data, constr_data, i_data}
use cardano/address.{VerificationKey}
use cardano/transaction.{NoDatum, Output}
use treasury/fixtures
use treasury/settings.{
  FeeTerms, TreasurySettings, min_apply_delay, validate_datum,
}
use treasury/venue.{Dex, Lending, PositionDatum, venues_valid}

// ------------------------------------------------------------------- the launch

/// The community's settings for the deployment: the launch runs this predicate
/// (`treasury_settings`'s mint), so a policy that is not admissible here never
/// reaches a UTxO.
fn settings_admissible() -> Bool {
  let datum: Data = TreasurySettings {
    apply_delay: min_apply_delay,
    fee: FeeTerms {
      beneficiary: VerificationKey(fixtures.operator),
      rate_bps: 500,
    },
  }
  validate_datum(datum)
}

// ------------------------------------------------------------------- the steps

/// The wallet funds the venue: the treasury's value reaches the venue's script
/// and the venue's position comes back to the adapter, labelled.
fn funded() -> List<Output> {
  [fixtures.pool_output(fixtures.ada(40_000_000)), fixtures.returned_position()]
}

/// The redeem: the position UTxO is spent and the treasury's value comes home
/// to its own wallet.
fn redeemed() -> List<Output> {
  [fixtures.wallet_output(fixtures.lp(100))]
}

/// The redeploy: the same position goes back out to the venue.
fn redeployed() -> List<Output> {
  [fixtures.pool_output(fixtures.lp(100))]
}

// ---------------------------------------------------------------- the refusals

/// The venue is paid but the adapter keeps nothing: there is no position to
/// come back.
fn funded_without_a_position_returning() -> List<Output> {
  [fixtures.pool_output(fixtures.ada(40_000_000))]
}

/// The position comes back to the adapter, but the output carries no label.
fn unlabelled_adapter_output() -> List<Output> {
  [
    fixtures.pool_output(fixtures.ada(40_000_000)),
    fixtures.at_script(fixtures.adapter, fixtures.lp(100), NoDatum),
  ]
}

/// The position leaves for a script the allow-list does not name.
fn position_leaving_for_an_unapproved_script() -> List<Output> {
  [fixtures.at_script(fixtures.other_pool, fixtures.lp(100), NoDatum)]
}

// --------------------------------------------------------------- the lifecycle

test the_lifecycle_launches_funds_returns_and_redeploys() {
  and {
    // The launch. The deployment's settings policy is admissible, and the venue
    // allow-list is well formed — a deployment parameter of both venue scripts,
    // checked here by the rule `treasury_venue_bound.publish` runs when the
    // wallet registers the bound.
    settings_admissible(),
    venues_valid(fixtures.venues(), fixtures.adapter),
    // The wallet funds the venue, and the venue's position returns to the
    // adapter labelled — "the position comes back" is a property of the rule,
    // not of our bookkeeping.
    fixtures.funding(funded()),
    // The position is spent: redeemed to the treasury's own wallet.
    fixtures.custody(redeemed(), fixtures.spends_only()),
    // The same position is redeployed to the venue.
    fixtures.custody(redeployed(), fixtures.spends_only()),
  }
}

// ----------------------------------------------------------------- the refusals

test a_position_leaving_for_an_unapproved_script_is_refused() {
  // The custody rule returns `false`: the destination is neither the
  // treasury's wallet nor the adapter nor an allow-listed venue.
  !fixtures.custody(
    position_leaving_for_an_unapproved_script(),
    fixtures.spends_only(),
  )
}

test a_fund_with_no_position_returning_fails() fail {
  // The funding rule fails the transaction outright: an allow-listed venue was
  // paid and the adapter holds no position at all.
  fixtures.funding(funded_without_a_position_returning())
}

test an_unlabelled_adapter_output_fails() fail {
  // The funding rule fails the transaction: an adapter output without the
  // position label is not a position the deployment can attribute.
  fixtures.funding(unlabelled_adapter_output())
}

// ---------------------------------------------------------------------- the ABI

/// The label's encoding is the ABI our off-chain venue flows and the venue's
/// own scoop agree on, so it is pinned against a literal `Data`: `Constr 0` with
/// the four fields in declaration order — venue, position, kind, opened_at —
/// and the kind as an empty `Constr` (`Dex` = 0, `Lending` = 1).
///
/// A reshape of `PositionDatum` (a reordered field, a renamed kind, a different
/// constructor index) moves this encoding, and the two chains would then
/// disagree about what a position label means — off-chain code building one
/// shape while the rule reads another. That mismatch is caught here rather than
/// on a devnet.
test the_position_label_is_encoded_as_the_venue_writes_it() {
  let dex = constr_data(
    0,
    [
      b_data(fixtures.pool),
      b_data(fixtures.lp_policy),
      constr_data(0, []),
      i_data(1_000),
    ],
  )
  and {
    // `PositionDatum` encodes as `Constr 0` with the four fields in the order
    // they are declared.
    encoded(
      PositionDatum {
        venue: fixtures.pool,
        position: fixtures.lp_policy,
        kind: Dex,
        opened_at: 1_000,
      },
    ) == dex,
    // A lending receipt is the same label with the kind's other constructor.
    encoded(
      PositionDatum {
        venue: fixtures.pool,
        position: fixtures.lp_policy,
        kind: Lending,
        opened_at: 1_000,
      },
    ) == constr_data(
      0,
      [
        b_data(fixtures.pool),
        b_data(fixtures.lp_policy),
        constr_data(1, []),
        i_data(1_000),
      ],
    ),
    // The literal reads back as the record — the label our rules accept and a
    // client renders.
    decodes_to(dex),
    // And the field order is load-bearing: the first two swapped is a different
    // label, not an equivalent one.
    !decodes_to(
      constr_data(
        0,
        [
          b_data(fixtures.lp_policy),
          b_data(fixtures.pool),
          constr_data(0, []),
          i_data(1_000),
        ],
      ),
    ),
  }
}

/// A label's `Data` encoding: the record coerced to `Data` by the annotation,
/// which is exactly what the off-chain flows build and the venue's scoop writes.
fn encoded(label: PositionDatum) -> Data {
  let data: Data = label
  data
}

/// Whether a label decodes to the position this deployment opened.
fn decodes_to(data: Data) -> Bool {
  expect label: PositionDatum = data
  and {
    label.venue == fixtures.pool,
    label.position == fixtures.lp_policy,
    label.kind == Dex,
    label.opened_at == 1_000,
  }
}
