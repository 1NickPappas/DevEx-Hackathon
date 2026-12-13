/-
Treasury index - the DAO directory entry policy, proved on the compiled `mint`
handler.

Properties about the compiled handler of `on-chain/validators/treasury_index.ak`,
the one **parameterless** validator in the deployment. Every other identifier is
seed-derived, so no two DAOs share a script hash and a client cannot ask "which
DAOs exist?"; this policy supplies the missing stable handle, and nothing else.
Being parameterless, the compiled program has a single top-level lambda -

    \ctx

- and the handler's own redeemer, policy and transaction are read out of `ctx`
(`scriptContextRedeemer`, `scriptContextScriptInfo`), not passed as CEK
arguments. Note the arity: no parameter plus the context, where
`Formal/Treasury/Admin/Datum.lean` applies one parameter plus the context and
`Formal/Treasury/Registry/Datum.lean` five.

## The wrapper layer, which `aiken check` never reaches

`aiken build -u` dumps the *whole* compiled multivalidator once per purpose it
declares, and for this validator
`artifacts/treasury_index.treasury_index.mint.uplc`, `...spend.uplc` and
`...else.uplc` are byte-identical. So the flat under test is the wrapper: the
`mint` dispatch, the `spend` dispatch (whose body is `fail`) and the
`else(_) { fail }` arm, none of which the Aiken tests observe - they call
`treasury/index.validate_mint` directly. `spend_purpose_rejected` and
`else_purpose_rejected` pin the dispatch down: the accepted mint context is run
under `SpendingScript` and under `RewardingScript`, so a rejection there can only
come from the wrapper.

## The predicate: `validate_mint` (`on-chain/lib/treasury/index.ak`)

The mint body is `validate_mint(policy, self)`, and `validate_mint` composes six
checks:

  * **exactly one asset under this policy**: `expect [Pair(name, quantity)] =
    mint |> tokens(policy) |> dict.to_pairs()`. A second name riding along would
    let one transaction publish two entries under the one handle, so the `expect`
    fails the transaction rather than picking one.
  * **the name is a spent input's transaction id**: `list.any(inputs, fn(i) {
    i.output_reference.transaction_id == name })`. An input is spent once, ever,
    so the name is globally unique and can never be re-minted - the one-shot
    guarantee, without a seed parameter to hang it on.
  * **exactly one output holds the entry, at this policy's own address**: the
    outputs are filtered by `has_nft_strict(o.value, policy, name)` and `expect`ed
    to be a single one, whose `address.payment_credential` must be
    `Script(entry_script)` with `entry_script == policy`, and whose datum must be
    `InlineDatum`. A hash is not readable without the datum itself, so an entry
    whose datum is only a hash cannot enumerate a DAO; and one address listing
    every entry is what makes discovery a single request.
  * **the datum is a well-formed `IndexDatum`**: `id != ""` (an entry must be
    identifiable) and `config != ""` (without the operator set a client cannot
    show who may move the funds).
  * **the treasury NFT is minted under the very policy the entry names**:
    `mints_treasury_nft_for(mint, treasury)` looks for `+1` of the `treasury`
    asset name under `treasury_policy` anywhere in the flattened mint. So an
    entry cannot be published without a wallet deployment in the same
    transaction: the claimed treasury and the minted treasury NFT are the same
    script.
  * `quantity == 1`: the entry token is an NFT, not a fungible claim.

A parameterless policy cannot check that the named treasury *is* this project's
wallet script (that hash is seed-derived and unknowable here), so the directory
is permissionless by construction - a client that needs certainty verifies the
claimed addresses against the chain. That trust boundary is the validator's
documented design, not something a proof could remove.

## Fixture

The concrete contexts mirror `on-chain/lib/treasury/index.test.ak`. Every
association map lists its keys in the ledger's canonical ascending-byte order:
Aiken's `dict.get_or_else` early-exits once the key under the cursor is `>=` the
searched key, so an out-of-order map silently resolves lookups to the default and
the theorems become vacuous. The policies are chosen so this order is visible in
the literal: `""` (ada) < `"index_policy…"` < `"other_script…"` <
`"treasury_policy…"`. `Value` is a Plutus association map (`Data.Map`), not a
list of pairs.

> [!IMPORTANT]
> The prelude's `Option` wire encoding is `None = Constr 1 []`,
> `Some(x) = Constr 0 [x]` (NOT `None = 0`), the same order as the
> `CardanoLedgerApi` `IsData (Option a)` instance used here; the unused
> `txInfoCurrentTreasuryAmount` / `txInfoTreasuryDonation` slots are therefore
> `Constr 1 []`.

- Completeness: a well-formed entry - a unique name taken from a spent input's
  transaction id, the policy's own address, an inline `IndexDatum`, quantity `1`,
  and the treasury NFT minted alongside it under the named policy - is accepted.
- Robustness:   the same launch with a second asset under the policy, a quantity
  of `2`, a name no spent input carries, an entry at a key or another script's
  address, a missing inline datum, a datum only a hash, an empty `id`, a datum
  that is not an `IndexDatum`, two outputs holding the entry, no treasury NFT, or
  the treasury NFT under another policy is rejected; and the accepted launch is
  rejected under the spend and rewarding purposes (`else(_) { fail }`).

All statements are about these *concrete* contexts, not a universally quantified
rule; Blaster discharges them by symbolically executing the CEK machine on the
compiled bytecode. Each rejection twin is built from the accepted one, differing
in exactly the one field under test.
-/
import Blaster
import PlutusCore.UPLC
import CardanoLedgerApi.V3
import Formal.Common
import Formal.Treasury.Index.Script

namespace Formal.Treasury.Index.Datum

open PlutusCore.UPLC.Term (Program Const)
open PlutusCore.ByteString (ByteString)
open PlutusCore.Data (Data)
open CardanoLedgerApi.IsData.Class (IsData toTerm)
open CardanoLedgerApi.V3
  (Address Credential OutputDatum Redeemer ScriptContext ScriptInfo ScriptPurpose
   TxId TxInInfo TxOut TxOutRef TxInfo Value)
open Formal.Treasury.Index.Script (mintValidator)
open PlutusCore.UPLC.CekMachine (cekExecuteProgram)

/-! ## The fixture's constants -/

/-- The validator's own policy id: the minting policy under which the entry token
lives, and the address it must land at (28 bytes). Also read by the mint handler
out of `scriptContextScriptInfo = MintingScript index_policy`. -/
def indexPolicy : ByteString := "index_policy_28_bytes_long!!"

/-- The policy the entry *names* as its treasury, and where the `treasury` NFT
must be minted (28 bytes). -/
def treasuryPolicy : ByteString := "treasury_policy_28_bytes_lng"

/-- Another 28-byte script hash: a stand-in for the other hashes an entry carries
and for an entry placed at the wrong script address. -/
def otherPolicy : ByteString := "other_script_28_bytes_long!!"

/-- The owner of the seed UTxO's key address - the deployment behind an entry
(28 bytes). -/
def ownerHash : ByteString := "owner_vk_hash_28_bytes_long!"

/-- The transaction id of the seed input, and therefore the accepted entry's
asset name (32 bytes). -/
def txId : ByteString := "tx_id_placeholder_32_bytes!!!!!!"

/-- A second 32-byte transaction id: a name no spent input carries, and a datum
hash. -/
def otherTxId : ByteString := "other_tx_id_32_bytes_long!!!!!!!"

/-- The DAO's display label (`IndexDatum.id`; non-empty by rule). -/
def daoId : ByteString := "dao-cd08cb04949a"

/-- The treasury NFT's asset name, as `smart_wallet` mints it. -/
def treasuryTokenName : ByteString := "treasury"

/-! ## The context's pieces -/

/-- A `VerificationKey` credential: `Constr 0 [B hash]`. -/
def vkCredential (h : ByteString) : Credential := .PubKeyCredential h

/-- A `Script` credential: `Constr 1 [B hash]`. -/
def scriptCredential (h : ByteString) : Credential := .ScriptCredential h

/-- An address with the given payment credential and no stake credential. -/
def address (c : Credential) : Address :=
  { addressCredential := c, addressStakingCredential := none }

/-- `from_script(h)`: the address an entry must sit at. -/
def scriptAddress (h : ByteString) : Address := address (scriptCredential h)

/-- `from_verification_key(h)`: the seed UTxO's (and, wrongly, an entry's) key
address. -/
def keyAddress (h : ByteString) : Address := address (vkCredential h)

/-- The seed UTxO's reference: index 0 of the spent transaction, whose id is the
accepted entry's name. -/
def seedOutRef : TxOutRef := { txOutRefId := txId, txOutRefIdx := 0 }

/-- `qty` ada as a `Value` entry. The ada policy id is `""`, which sorts first in
canonical ascending-byte order. -/
def ada (qty : Int) : Data × Data := (Data.B "", Data.Map [(Data.B "", Data.I qty)])

/-! ## The mint and the entry -/

/-- The entry token under this policy: one asset name at `qty`. -/
def entryTokens (name : ByteString) (qty : Int) : Data × Data :=
  (Data.B indexPolicy, Data.Map [(Data.B name, Data.I qty)])

/-- Two asset names under this policy: what `expect [Pair(name, quantity)]` must
refuse. Keys ascending (`other_tx_id…` < `tx_id_place…`). -/
def twoEntryTokens : Data × Data :=
  (Data.B indexPolicy,
   Data.Map [(Data.B otherTxId, Data.I 1), (Data.B txId, Data.I 1)])

/-- The treasury NFT minted alongside an entry: `+1` of `treasury` under
`treasury_policy`. -/
def treasuryTokens : Data × Data :=
  (Data.B treasuryPolicy, Data.Map [(Data.B treasuryTokenName, Data.I 1)])

/-- The treasury NFT under *another* policy: the entry claims `treasury_policy`,
so this must not satisfy `mints_treasury_nft_for`. -/
def foreignTreasuryTokens : Data × Data :=
  (Data.B otherPolicy, Data.Map [(Data.B treasuryTokenName, Data.I 1)])

/-- The accepted mint: the entry token (named after the spent input) plus the
treasury NFT. Keys ascending (`index_policy…` < `treasury_policy…`). -/
def goodMint : Value := [entryTokens txId 1, treasuryTokens]

/-- `IndexDatum { id, treasury, proposal_policy, vote, settings, config }` as
`Data` - `Constr 0 [B id, B treasury, B proposal_policy, B vote, B settings,
B config]`. -/
def indexDatum (id treasury proposalPolicy vote settings config : ByteString) : Data :=
  Data.Constr 0
    [ Data.B id, Data.B treasury, Data.B proposalPolicy, Data.B vote
    , Data.B settings, Data.B config ]

/-- The accepted entry datum: a non-empty label, the named treasury, and the
four sibling hashes a client needs to enumerate the DAO. -/
def entryDatum : Data :=
  indexDatum daoId treasuryPolicy otherPolicy otherPolicy otherPolicy otherPolicy

/-- The same datum with an empty `id`: an entry no client can identify. -/
def emptyIdDatum : Data :=
  indexDatum "" treasuryPolicy otherPolicy otherPolicy otherPolicy otherPolicy

/-- The same datum with an empty `config`: an entry that names no operator set. -/
def anonymoCfgDatum : Data :=
  indexDatum daoId treasuryPolicy otherPolicy otherPolicy otherPolicy ""

/-- An entry output at `addr`, carrying the entry token named `name` (and ada)
with an inline datum. `has_nft_strict` tolerates ada and nothing else. -/
def entryOutputAt (addr : Address) (name : ByteString) (datum : OutputDatum) : TxOut :=
  { txOutAddress := addr
    txOutValue := [ada 2_000_000, entryTokens name 1]
    txOutDatum := datum
    txOutReferenceScript := none }

/-- The accepted entry output: the policy's own address, the inline entry datum. -/
def entryOutput (name : ByteString) : TxOut :=
  entryOutputAt (scriptAddress indexPolicy) name (.OutputDatum entryDatum)

/-- The seed UTxO the entry's name is taken from: a key address, at `seedOutRef`.
Only its output reference is read. -/
def seedInput : TxInInfo :=
  { txInInfoOutRef := seedOutRef
    txInInfoResolved :=
      { txOutAddress := keyAddress ownerHash
        txOutValue := [ada 5_000_000]
        txOutDatum := .NoOutputDatum
        txOutReferenceScript := none } }

/-! ## Redeemers and the transaction -/

/-- The mint's own redeemer: `()`. The handler's `_redeemer` is `Data` and never
read. -/
def unitRedeemer : Redeemer := Data.Constr 0 []

/-- Aiken's `interval.everything`: lower bound `-inf` inclusive, upper `+inf`
inclusive (`IntervalBoundType` is
`NegativeInfinity | Finite | PositiveInfinity`). Never read on this path. -/
def everythingRange : Data :=
  Data.Constr 0
    [ Data.Constr 0 [Data.Constr 0 [], Data.Constr 1 []]
    , Data.Constr 0 [Data.Constr 2 [], Data.Constr 1 []] ]

/-- The launch's `TxInfo`: `inputs` spent, `outputs` written, `mint` minted.
Everything else is empty (`TxInfo`'s option-valued fields are the prelude's
`None`, `Constr 1 []`). -/
def launchTxInfo (inputs : List TxInInfo) (outputs : List TxOut) (mint : Value) : TxInfo :=
  { txInfoInputs := inputs
    txInfoReferenceInputs := []
    txInfoOutputs := outputs
    txInfoFee := 0
    txInfoMint := mint
    txInfoTxCerts := []
    txInfoWdrl := []
    txInfoValidRange := everythingRange
    txInfoSignatories := []
    txInfoRedeemers := []
    txInfoData := []
    txInfoId := txId
    txInfoVotes := []
    txInfoProposalProcedures := []
    txInfoCurrentTreasuryAmount := Data.Constr 1 []
    txInfoTreasuryDonation := Data.Constr 1 [] }

/-- A launch context: the given inputs, outputs and mint, run under the
`MintingScript` purpose for this validator's own policy. -/
def mintCtx (inputs : List TxInInfo) (outputs : List TxOut) (mint : Value) : ScriptContext :=
  { scriptContextTxInfo := launchTxInfo inputs outputs mint
    scriptContextRedeemer := unitRedeemer
    scriptContextScriptInfo := .MintingScript indexPolicy }

/-! ## The contexts under test -/

/-- The accepted entry: one name, taken from the spent input's transaction id, at
the policy's own address, with an inline `IndexDatum`, plus the treasury NFT
minted under the policy the datum names. -/
def wellFormedCtx : ScriptContext := mintCtx [seedInput] [entryOutput txId] goodMint

/-- The same launch minting a second asset name under the policy: the
single-pair `expect` fails. -/
def secondAssetCtx : ScriptContext :=
  mintCtx [seedInput] [entryOutput txId] [twoEntryTokens, treasuryTokens]

/-- The same launch minting a quantity of `2` (the output still holds one, so the
`expect` is reached): `quantity == 1` is false. -/
def quantityTwoCtx : ScriptContext :=
  mintCtx [seedInput] [entryOutput txId] [entryTokens txId 2, treasuryTokens]

/-- The same launch whose name no spent input carries: the one-shot rule fails. -/
def foreignNameCtx : ScriptContext :=
  mintCtx [seedInput] [entryOutput otherTxId] [entryTokens otherTxId 1, treasuryTokens]

/-- The same launch whose entry sits at a key address: `payment_credential` is
not a `Script`, so the output `expect` fails. -/
def keyAddressCtx : ScriptContext :=
  mintCtx [seedInput]
    [entryOutputAt (keyAddress ownerHash) txId (.OutputDatum entryDatum)]
    goodMint

/-- The same launch whose entry sits behind *another* script's address: one
address must list them all, so `entry_script == policy` is false. -/
def otherScriptAddressCtx : ScriptContext :=
  mintCtx [seedInput]
    [entryOutputAt (scriptAddress otherPolicy) txId (.OutputDatum entryDatum)]
    goodMint

/-- The same launch whose entry carries no datum at all: the `InlineDatum`
`expect` fails. -/
def noDatumCtx : ScriptContext :=
  mintCtx [seedInput] [entryOutputAt (scriptAddress indexPolicy) txId .NoOutputDatum] goodMint

/-- The same launch whose entry carries only a datum *hash*: a client could not
read the entry without the datum itself. -/
def datumHashCtx : ScriptContext :=
  mintCtx [seedInput]
    [entryOutputAt (scriptAddress indexPolicy) txId (.OutputDatumHash otherTxId)]
    goodMint

/-- The same launch whose entry datum has an empty `id`. -/
def emptyIdCtx : ScriptContext :=
  mintCtx [seedInput]
    [entryOutputAt (scriptAddress indexPolicy) txId (.OutputDatum emptyIdDatum)]
    goodMint

/-- The same launch whose entry datum names no operator set (`config == ""`). -/
def anonymousConfigCtx : ScriptContext :=
  mintCtx [seedInput]
    [entryOutputAt (scriptAddress indexPolicy) txId (.OutputDatum anonymoCfgDatum)]
    goodMint

/-- The same launch whose entry datum is not an `IndexDatum` at all: `I(42)`,
which the cast fails on. -/
def notAnEntryCtx : ScriptContext :=
  mintCtx [seedInput]
    [entryOutputAt (scriptAddress indexPolicy) txId (.OutputDatum (Data.I 42))]
    goodMint

/-- The same launch writing *two* outputs holding the entry: the token's home
would be ambiguous. -/
def twoEntriesCtx : ScriptContext :=
  mintCtx [seedInput] [entryOutput txId, entryOutput txId] goodMint

/-- The same launch minting no treasury NFT: an entry with no deployment behind
it - the spam case the tie prevents. -/
def noTreasuryNftCtx : ScriptContext :=
  mintCtx [seedInput] [entryOutput txId] [entryTokens txId 1]

/-- The same launch minting the `treasury` name under *another* policy: the entry
claims `treasury_policy`, so the NFT is not the named treasury's. -/
def foreignTreasuryNftCtx : ScriptContext :=
  mintCtx [seedInput] [entryOutput txId] [entryTokens txId 1, foreignTreasuryTokens]

/-- The accepted launch invoked under the **spend** purpose instead: the script's
`spend` body is `fail` (an entry is permanent). -/
def spendPurposeCtx : ScriptContext :=
  { wellFormedCtx with
    scriptContextScriptInfo := .SpendingScript seedOutRef (some entryDatum) }

/-- The accepted launch invoked under the **rewarding** purpose instead: neither
purpose is declared, so the wrapper's `else(_) { fail }` refuses it. -/
def elsePurposeCtx : ScriptContext :=
  { wellFormedCtx with scriptContextScriptInfo := .RewardingScript (scriptCredential otherPolicy) }

/-! ## Running the compiled handler -/

/-- Run the compiled handler on `ctx`. This validator is parameterless, so the
`ScriptContext` is the program's only argument. -/
def run (ctx : ScriptContext) :=
  cekExecuteProgram mintValidator [toTerm ctx] 5000000

/-- The compiled validator **accepts** `ctx` (halts with unit). -/
def accepts (ctx : ScriptContext) : Prop := run ctx = .Halt (.VCon Const.Unit)

/-- The compiled validator **rejects** `ctx`. -/
def rejects (ctx : ScriptContext) : Prop := ¬ accepts ctx

/-! ## Theorems -/

/-- **Completeness.** A well-formed entry - a unique name taken from a spent
input's transaction id, the policy's own address, an inline `IndexDatum`, a
quantity of `1`, and the treasury NFT minted alongside it under the named policy
- is accepted: the DAO is enumerable from this one stable policy. -/
theorem well_formed_entry_accepts : accepts wellFormedCtx := by
  blaster

/-- **Robustness.** A second asset name under the policy is rejected: `expect
[Pair(name, quantity)]` refuses to pick one of two entries. -/
theorem second_asset_under_the_policy_rejected : rejects secondAssetCtx := by
  blaster

/-- **Robustness.** A quantity of `2` is rejected: one entry per name, and the
entry token must be an NFT. -/
theorem quantity_two_rejected : rejects quantityTwoCtx := by
  blaster

/-- **Robustness.** A name no spent input carries is rejected: the name is what
makes the entry unique and un-re-mintable. -/
theorem name_not_a_spent_input_rejected : rejects foreignNameCtx := by
  blaster

/-- **Robustness.** An entry at a *key* address is rejected: the entry must sit
behind this policy's script credential. -/
theorem entry_at_a_key_address_rejected : rejects keyAddressCtx := by
  blaster

/-- **Robustness.** An entry behind another script's address is rejected: one
address has to list them all, or discovery needs a policy query again. -/
theorem entry_at_another_scripts_address_rejected : rejects otherScriptAddressCtx := by
  blaster

/-- **Robustness.** An entry with no datum is rejected: a client must be able to
read what the entry claims. -/
theorem entry_without_inline_datum_rejected : rejects noDatumCtx := by
  blaster

/-- **Robustness.** An entry whose datum is only a hash is rejected. -/
theorem entry_with_a_datum_hash_rejected : rejects datumHashCtx := by
  blaster

/-- **Robustness.** An entry with an empty `id` is rejected: an entry must be
identifiable. -/
theorem entry_with_an_empty_id_rejected : rejects emptyIdCtx := by
  blaster

/-- **Robustness.** An entry with an empty `config` is rejected: without the
operator set a client cannot show who may move the funds. This one is the
validator's own `and` check, not a decode failure. -/
theorem entry_without_an_operator_set_rejected : rejects anonymousConfigCtx := by
  blaster

/-- **Robustness.** A datum that is not an `IndexDatum` is rejected. -/
theorem datum_that_is_not_an_entry_rejected : rejects notAnEntryCtx := by
  blaster

/-- **Robustness.** Two outputs holding the entry are rejected: the token's home
would be ambiguous. -/
theorem two_outputs_holding_the_entry_rejected : rejects twoEntriesCtx := by
  blaster

/-- **Robustness.** A launch minting no treasury NFT is rejected: an entry
without a deployment behind it is exactly the spam the tie prevents. -/
theorem without_the_treasury_nft_rejected : rejects noTreasuryNftCtx := by
  blaster

/-- **Robustness.** A launch minting the `treasury` name under another policy is
rejected: the entry names `treasury_policy`, and the NFT must be minted under
it. -/
theorem treasury_nft_under_another_policy_rejected : rejects foreignTreasuryNftCtx := by
  blaster

/-- **Robustness (the wrapper).** The accepted launch invoked under the **spend**
purpose is rejected: an entry is permanent, and this script's spend arm is
`fail`. The context differs from `well_formed_entry_accepts` in exactly
`scriptContextScriptInfo`. -/
theorem spend_purpose_rejected : rejects spendPurposeCtx := by
  blaster

/-- **Robustness (the wrapper).** The accepted launch invoked under a purpose the
script does not declare is rejected by `else(_) { fail }`. -/
theorem else_purpose_rejected : rejects elsePurposeCtx := by
  blaster

end Formal.Treasury.Index.Datum
