//// Tests for the directory entry mint. One accepted shape - a unique name, the
//// policy's own address, an inline `IndexDatum`, and the treasury NFT minted
//// alongside it - and the refusals that keep an entry from being duplicated,
//// forged in place, or published without a deployment behind it.
////
//// The one-shot rule is the interesting one: the name must be a spent input's
//// transaction id, so the tests drive it through the fixture input's `tx_id`
//// and then move each other half of the shape one at a time.

use cardano/address.{from_script, from_verification_key}
use cardano/assets.{Assets}
use cardano/transaction.{
  Datum, DatumHash, InlineDatum, Input, NoDatum, Output, OutputReference,
  Transaction, placeholder,
}
use treasury/index.{IndexDatum, treasury_token_name, validate_mint}

const index_policy =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const treasury_policy =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const other_policy = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const owner = #"22222222222222222222222222222222222222222222222222222222"

const dao_id = "dao-cd08cb04949a"

/// The transaction id every fixture input carries. The entry's name must equal
/// it, which is what makes it "a spent input's transaction id".
const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

const other_tx_id =
  #"1111111111111111111111111111111111111111111111111111111111111111"

// ------------------------------------------------------------------ fixtures

/// An input at the owner's key address, carrying `tx_id` - the seed the entry's
/// name has to come from.
fn seed_input() -> Input {
  Input {
    output_reference: OutputReference { transaction_id: tx_id, output_index: 0 },
    output: Output {
      address: from_verification_key(owner),
      value: assets.from_lovelace(5_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// The entry datum, naming `treasury_policy`'s script as the treasury.
fn entry_datum() -> Data {
  let d: Data =
    IndexDatum {
      id: dao_id,
      treasury: treasury_policy,
      proposal_policy: other_policy,
      vote: other_policy,
      settings: other_policy,
      config: other_policy,
    }
  d
}

/// An entry output at `index_policy`'s own address carrying `name` under that
/// policy, with `datum`.
fn entry_output(name: ByteArray, datum: Datum) -> Output {
  Output {
    address: from_script(index_policy),
    value: assets.from_lovelace(2_000_000)
      |> assets.add(index_policy, name, 1),
    datum,
    reference_script: None,
  }
}

fn inline_entry(name: ByteArray) -> Output {
  entry_output(name, InlineDatum(entry_datum()))
}

/// The whole accepted mint: the entry token named after the spent input, plus
/// the treasury NFT under the policy the entry names.
fn good_mint() -> Assets {
  assets.from_asset(index_policy, tx_id, 1)
    |> assets.add(treasury_policy, treasury_token_name, 1)
}

fn mint_tx(inputs: List<Input>, outputs: List<Output>, mint: Assets) -> Transaction {
  Transaction { ..placeholder, inputs, outputs, mint }
}

// ------------------------------------------------------------------ accepted

test accepts_a_well_formed_entry() {
  validate_mint(
    index_policy,
    mint_tx([seed_input()], [inline_entry(tx_id)], good_mint()),
  )
}

// ------------------------------------------------------------------ refusals

test rejects_a_second_asset_under_the_same_policy() fail {
  // A second name riding along would let one transaction publish two entries
  // under the one handle, so `expect` a single pair.
  let mint =
    good_mint() |> assets.add(index_policy, other_tx_id, 1)
  validate_mint(
    index_policy,
    mint_tx([seed_input()], [inline_entry(tx_id), inline_entry(other_tx_id)], mint),
  )
}

test rejects_a_quantity_of_two() fail {
  let mint =
    assets.from_asset(index_policy, tx_id, 2)
      |> assets.add(treasury_policy, treasury_token_name, 1)
  validate_mint(index_policy, mint_tx([seed_input()], [inline_entry(tx_id)], mint))
}

test rejects_a_burn_of_the_entry() fail {
  let mint =
    assets.from_asset(index_policy, tx_id, -1)
      |> assets.add(treasury_policy, treasury_token_name, 1)
  validate_mint(index_policy, mint_tx([seed_input()], [inline_entry(tx_id)], mint))
}

test rejects_a_name_that_is_not_a_spent_inputs_transaction_id() fail {
  // The name is what makes the entry unique; taken from thin air, the same
  // name could be minted again later.
  let mint =
    assets.from_asset(index_policy, other_tx_id, 1)
      |> assets.add(treasury_policy, treasury_token_name, 1)
  validate_mint(
    index_policy,
    mint_tx([seed_input()], [inline_entry(other_tx_id)], mint),
  )
}

test rejects_an_entry_at_a_key_address() fail {
  let output =
    Output {
      address: from_verification_key(owner),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(index_policy, tx_id, 1),
      datum: InlineDatum(entry_datum()),
      reference_script: None,
    }
  validate_mint(index_policy, mint_tx([seed_input()], [output], good_mint()))
}

test rejects_an_entry_at_another_scripts_address() fail {
  // One address has to list them all, or discovery needs a policy query again.
  let output =
    Output {
      address: from_script(other_policy),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(index_policy, tx_id, 1),
      datum: InlineDatum(entry_datum()),
      reference_script: None,
    }
  validate_mint(index_policy, mint_tx([seed_input()], [output], good_mint()))
}

test rejects_an_entry_with_no_datum() fail {
  validate_mint(
    index_policy,
    mint_tx([seed_input()], [entry_output(tx_id, NoDatum)], good_mint()),
  )
}

test rejects_an_entry_whose_datum_is_only_a_hash() fail {
  // A hash is not readable without the datum itself, so a client could not
  // enumerate the DAO from it.
  validate_mint(
    index_policy,
    mint_tx([seed_input()], [entry_output(tx_id, DatumHash(other_tx_id))], good_mint()),
  )
}

test rejects_an_entry_with_an_empty_id() fail {
  let empty: Data =
    IndexDatum {
      id: "",
      treasury: treasury_policy,
      proposal_policy: other_policy,
      vote: other_policy,
      settings: other_policy,
      config: other_policy,
    }
  validate_mint(
    index_policy,
    mint_tx([seed_input()], [entry_output(tx_id, InlineDatum(empty))], good_mint()),
  )
}

test rejects_a_datum_that_is_not_an_entry() fail {
  let nonsense: Data = 42
  validate_mint(
    index_policy,
    mint_tx([seed_input()], [entry_output(tx_id, InlineDatum(nonsense))], good_mint()),
  )
}

test rejects_two_outputs_holding_the_entry() fail {
  // Exactly one: otherwise the token's home is ambiguous.
  validate_mint(
    index_policy,
    mint_tx([seed_input()], [inline_entry(tx_id), inline_entry(tx_id)], good_mint()),
  )
}

test rejects_when_no_treasury_nft_is_minted() fail {
  // An entry with no deployment behind it - the spam case the tie prevents.
  let mint = assets.from_asset(index_policy, tx_id, 1)
  validate_mint(index_policy, mint_tx([seed_input()], [inline_entry(tx_id)], mint))
}

test rejects_when_the_treasury_nft_is_under_another_policy() fail {
  // The entry claims `treasury_policy`; the NFT has to be minted under it.
  let mint =
    assets.from_asset(index_policy, tx_id, 1)
      |> assets.add(other_policy, treasury_token_name, 1)
  validate_mint(index_policy, mint_tx([seed_input()], [inline_entry(tx_id)], mint))
}

test rejects_an_entry_with_no_operator_set() fail {
  // Without the config instance a client cannot show who may move the funds,
  // so an entry that does not name one is refused.
  let anonymous: Data =
    IndexDatum {
      id: dao_id,
      treasury: treasury_policy,
      proposal_policy: other_policy,
      vote: other_policy,
      settings: other_policy,
      config: "",
    }
  validate_mint(
    index_policy,
    mint_tx([seed_input()], [entry_output(tx_id, InlineDatum(anonymous))], good_mint()),
  )
}

test rejects_two_entries_each_named_after_a_spent_input() fail {
  // Both names are legitimately "a spent input's transaction id" - one entry
  // per transaction is the rule, not one per name.
  let second =
    Input {
      output_reference: OutputReference { transaction_id: other_tx_id, output_index: 0 },
      output: Output {
        address: from_verification_key(owner),
        value: assets.from_lovelace(5_000_000),
        datum: NoDatum,
        reference_script: None,
      },
    }
  let mint =
    assets.from_asset(index_policy, tx_id, 1)
      |> assets.add(index_policy, other_tx_id, 1)
      |> assets.add(treasury_policy, treasury_token_name, 1)
  validate_mint(
    index_policy,
    mint_tx([seed_input(), second], [inline_entry(tx_id), inline_entry(other_tx_id)], mint),
  )
}

