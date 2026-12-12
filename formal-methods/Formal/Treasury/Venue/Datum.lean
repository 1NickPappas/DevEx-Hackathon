/-
Treasury venue - the wallet spender and the adapter's delegate, proved on their
compiled handlers.

Properties about the compiled handlers of
`on-chain/validators/treasury_venue_bound.ak` and
`on-chain/validators/treasury_venue_delegate.ak`, the two validators that wire
`on-chain/lib/treasury/venue.ak` into the treasury. Both delegate the whole
decision to that module: the bound runs `validate_funding` on every spend, the
delegate runs `validate_position_spend` over the items `delegated_to` reports.

## Arity, and the wrapper layer `aiken check` never reaches

`treasury_venue_bound` is a *parameterized* validator with four parameters
(`wallet`, `wallet_token_name`, `adapter`, `venues`), so the compiled program has
five top-level lambdas -

    \wallet -> \wallet_token_name -> \adapter -> \venues -> \ctx

- and the parameters are applied as `Data`.
`treasury_venue_delegate` has five parameters (`wallet`, `settings_policy`,
`settings_token_name`, `adapter`, `venues`), so six:

    \wallet -> \settings_policy -> \settings_token_name -> \adapter -> \venues -> \ctx

Both counts are visible in the dumps' prefixes (`(lam i_0 (lam i_1 …`).

`aiken build -u` dumps the *whole* compiled multivalidator once per declared
purpose, and for each validator the `.publish`, `.withdraw` and `.else` dumps are
byte-identical (`plutus.json` gives one hash per validator). So each flat under
test is the wrapper: the purpose dispatch, both purpose bodies and the
`else(_) { fail }` arm - none of which `aiken check` can reach, since the Aiken
tests call `treasury/venue.validate_funding` / `validate_position_spend`
directly. The `spend_purpose_rejected` / `mint_purpose_rejected` twins reuse an
accepted transaction and move only `scriptContextScriptInfo`, so a rejection
there can only come from the dispatch.

## The bound: the stateless wallet guard, then the funding rule

The withdraw body is

    expect Script(own_hash) = account
    withdrawal.reference_withdraw(self, wallet, wallet_token_name, own_hash,
                                  Spender, fn(t) { validate_funding(t, adapter, venues) })

so acceptance needs **both** halves:

  * **the stateless wallet guard.** `reference_withdraw` demands the canonical
    `Data 0` for the script's own entry in the wallet datum's `spenders` map on
    the wallet **input** *and* the wallet **output**
    (`own_withdrawal_stateless_unchanged`), read from the NFT-bearing UTxO at
    `wallet`. A rewritten entry, an entry under another hash, or a wallet output
    that lost the NFT fails the transaction rather than returning `False` - the
    guard is a `expect`, not a predicate.
  * **the funding rule.** `validate_funding` is conditional and per-venue: for
    every venue on the allow-list, *either* no output pays that venue's script
    credential, *or* some output at the adapter carries the venue's position,
    labelled. A spend that touches no venue is unaffected, and value sent to a
    script that is not on the list is invisible to this bound (that is the
    wallet's recipient allow-list's business, and the delegate's for positions) -
    both pinned below, because a bound that demanded a position for *every*
    output would break the treasury's other flows.

`venues_valid` is **not** on this path: it is the deployment guard in the
`publish` arm, where a registration of this script's credential is accepted only
with a canonical stateless marker *and* a well-formed allow-list (no empty
position policy, no venue claiming the adapter - which would let the funding rule
pass with the treasury's own value - and no duplicate). The three malformed
allow-lists below are the accepted registration with only the `venues` parameter
changed.

## The delegate: the delegated kinds, and the position's destinations

The withdraw body is

    let items = delegated_to(self, settings_policy, settings_token_name, account)
    validate_position_spend(self, wallet, adapter, venues, items)

`delegated_to` reads the registry from the settings UTxO among the **reference
inputs** (by NFT), fails unless `account` is a script and unless something is
delegated to it, and reports the items whose script the registry maps to this
delegate's own hash. `validate_position_spend` then demands that **all four other
kinds are empty** and that at least one input was delegated, and applies the
custody rule: every output goes to the treasury's own wallet, back to the
adapter, or to an allow-listed venue, and every adapter output stays labelled.
**No key address is ever a legal destination**, so no operator can take custody,
and an unapproved script cannot receive a position.

The delegate's own withdrawal is in `txInfoWdrl` (the ledger requires it for the
reward purpose to run) and is *not* a delegated item: the registry maps the
adapter to this delegate, not the delegate to itself, so the self-entry is
filtered out - the accepted context below relies on exactly that.

The delegate's `publish` arm is the registration guard: a `RegisterCredential` or
`UnregisterCredential` certificate is accepted **unconditionally** (the
withdraw-0 script cannot run before it is registered, and refusing to unregister
would leave a script nobody can remove), and every other certificate fails.

## Fixture

The concrete contexts mirror `on-chain/lib/treasury/venue.test.ak` and the shared
fixture module `on-chain/lib/treasury/fixtures.ak`: one allow-listed venue (a DEX
pool at `pool`, whose position policy is `lp_policy`), the adapter, the
treasury's wallet script, and the operator's key hash. Both handlers are run
against the **same** deployment values, because the same allow-list governs both
directions.

Every association map lists its keys in the ledger's canonical ascending-byte
order: Aiken's `dict.get_or_else` / `pairs.has_key` early-exit once the key under
the cursor is `>=` the searched key, so an out-of-order map silently resolves
lookups to their default (quantities read `0`, `get` returns `None`) and the
theorems become vacuous. `Value` and `Pairs` are Plutus association maps
(`Data.Map`), not lists of pairs; the registry's keys are `adapter…` before
`delegate…`, and the withdrawal map of `a_delegated_withdrawal_rejected` is
written adapter-first for the same reason.

> [!IMPORTANT]
> The prelude's `Option` wire encoding is `None = Constr 1 []`,
> `Some(x) = Constr 0 [x]` (NOT `None = 0`), the same order as the
> `CardanoLedgerApi` `IsData (Option a)` instance used here: `SettingsDatum`'s
> `next` / `next_apply` are `Constr 1 []` for `None`, and a `TxOut`'s
> `NoOutputDatum` / `OutputDatumHash` / `OutputDatum` are tags 0 / 1 / 2.

- Completeness (bound): a spend that funds the allow-listed venue and brings its
  position back to the adapter, labelled, is accepted; so is a spend that touches
  no venue, one that pays a script that is not on the list, and one where only
  the first of two allow-listed venues is funded. A registration of this script's
  credential with a stateless wallet datum and a well-formed allow-list is
  accepted.
- Robustness (bound): the same funded spend with the adapter output dropped, its
  label dropped, the position sent to a key address, the label without the
  venue's position asset, the label naming another venue or claiming another
  kind, or the wallet datum rewritten / keyed elsewhere / on a wallet output that
  lost the NFT is rejected; and a registration with an empty position policy, a
  venue claiming the adapter, a duplicate venue or a credential the wallet does
  not list is rejected.
- Completeness (delegate): a spend of the adapter's position UTxO is accepted
  when every output goes to the treasury's wallet, stays at the adapter (still
  labelled), or reaches the allow-listed venue.
- Robustness (delegate): the same spend with an output sent to a key address or
  to an unapproved script, or with an adapter output that lost its label / names
  another venue / claims another kind is rejected; so is one that also mints,
  withdraws, certifies or votes through this delegate, one where nothing is
  delegated to it at all, and one whose settings reference input is missing,
  not registry-shaped, or names a delegate that is not 28 bytes.
- Both: the accepted contexts are rejected when the handler is invoked under
  another purpose (`else(_) { fail }`), and the delegate accepts a registration
  and a deregistration certificate but refuses any other certificate.

All statements are about these *concrete* contexts, not a universally quantified
rule; Blaster discharges them by symbolically executing the CEK machine on the
compiled bytecode. Each rejection twin is built from the accepted one, differing
in exactly the one field under test (or, for the deployment guard, in exactly the
`venues` parameter).

Every fixture below was cross-checked against Aiken's own interpreter before the
proofs were written - `aiken uplc eval
on-chain/artifacts/<validator>.<validator>.withdraw.uplc <params…> <ctx>` prints
`(con unit ())` for each accepted context and crashes for each refusal, so the
CEK machine and Aiken agree on all 41 contexts.
-/
import Blaster
import PlutusCore.UPLC
import CardanoLedgerApi.V3
import Formal.Common
import Formal.Treasury.Venue.Script

namespace Formal.Treasury.Venue.Datum

open PlutusCore.UPLC.Term (Const)
open PlutusCore.ByteString (ByteString)
open PlutusCore.Data (Data)
open CardanoLedgerApi.IsData.Class (IsData toTerm)
open CardanoLedgerApi.V3
  (Address Credential Delegatee OutputDatum Redeemer ScriptContext ScriptInfo
   TxCert TxId TxInInfo TxOut TxOutRef TxInfo Value Voter Withdrawals)
open Formal.Treasury.Venue.Script (boundValidator delegateValidator)
open PlutusCore.UPLC.CekMachine (cekExecuteProgram)

/-! ## The deployment's values -/

/-- The treasury's own wallet script: the `wallet` parameter of both scripts,
the only script a position may come home to, and the address the wallet UTxO's
NFT lives at. -/
def walletHash : ByteString := "wallet_hash_28_bytes_long!!!"

/-- The `wallet_token_name` parameter: the wallet's own NFT. -/
def walletTokenName : ByteString := "wallet"

/-- The adapter: the script the treasury's positions live at, and the `adapter`
parameter of both scripts. -/
def adapterHash : ByteString := "adapter_hash_28_bytes_long!!"

/-- The allow-listed venue's script: the only script the treasury's value may
reach on its way out. -/
def poolHash : ByteString := "pool_hash_28_bytes_long!!!!!"

/-- The policy that mints the venue's position asset (the LP token). -/
def lpPolicy : ByteString := "lp_policy_28_bytes_long!!!!!"

/-- A second venue's script, for the cases that need one that is *not*
allow-listed. -/
def otherPoolHash : ByteString := "other_pool_hash_28_bytes!!!!"

/-- The second venue's position policy. -/
def otherPolicy : ByteString := "other_policy_28_bytes_long!!"

/-- The operator's verification key: a key address, which no position may reach. -/
def operatorHash : ByteString := "operator_vk_hash_28_bytes!!!"

/-- The bound's own script hash: the reward credential it runs under, and the key
its own entry carries in the wallet datum's `spenders` map. -/
def boundHash : ByteString := "venue_bound_hash_28_bytes!!!"

/-- The delegate's own script hash: the reward credential it runs under, and the
value the registry maps the adapter to. -/
def delegateHash : ByteString := "delegate_hash_28_bytes_long!"

/-- The `settings_policy` parameter: the policy minting the settings NFT, which
pins the registry instance the delegate reads. -/
def settingsPolicy : ByteString := "settings_policy_28_bytes_ok!"

/-- The `settings_token_name` parameter: the settings NFT's asset name. -/
def settingsTokenName : ByteString := "settings"

/-- The pending transaction's id (`txInfoId`; never read on these paths). -/
def txId : ByteString := "tx_id_placeholder_32_bytes!!!!!!"

/-! ## Shared fixture builders -/

/-- A `VerificationKey` credential: `Constr 0 [B hash]`. -/
def vkCredential (h : ByteString) : Credential := .PubKeyCredential h

/-- A `Script` credential: `Constr 1 [B hash]`. -/
def scriptCredential (h : ByteString) : Credential := .ScriptCredential h

/-- An address with the given payment credential and no stake credential. -/
def address (c : Credential) : Address :=
  { addressCredential := c, addressStakingCredential := none }

/-- `from_script(h)`: the address of a UTxO locked by script `h`. -/
def scriptAddress (h : ByteString) : Address := address (scriptCredential h)

/-- The output reference of the UTxO at index `index`. -/
def ref (index : Int) : TxOutRef := { txOutRefId := txId, txOutRefIdx := index }

/-- `qty` ada as a `Value` entry. The ada policy id is `""`, which sorts first in
canonical ascending-byte key order. -/
def ada (qty : Int) : Data × Data := (Data.B "", Data.Map [(Data.B "", Data.I qty)])

/-- A value holding only ada. -/
def adaOnly (qty : Int) : Value := [ada qty]

/-- A value holding only one token: what a venue's position asset and the
settings NFT are read from. -/
def tokenValue (policy name : ByteString) (qty : Int) : Value :=
  [(Data.B policy, Data.Map [(Data.B name, Data.I qty)])]

/-- Ada plus one token: the shape `has_nft` / `has_nft_strict` accept. -/
def withToken (policy name : ByteString) (qty : Int) : Value :=
  [ada 2_000_000, (Data.B policy, Data.Map [(Data.B name, Data.I qty)])]

/-- `VenueKind.Dex` = `Constr 0 []`. -/
def dexKind : Data := Data.Constr 0 []

/-- `VenueKind.Lending` = `Constr 1 []`. -/
def lendingKind : Data := Data.Constr 1 []

/-- `Venue { script, position_policy, kind }` as `Data`. -/
def venueData (script policy : ByteString) (kind : Data) : Data :=
  Data.Constr 0 [Data.B script, Data.B policy, kind]

/-- The allow-listed venue: a DEX pool at `pool` whose position policy is
`lp_policy`. -/
def venue : Data := venueData poolHash lpPolicy dexKind

/-- A second venue, for the allow-list cases that need one. -/
def otherVenue : Data := venueData otherPoolHash otherPolicy dexKind

/-- `PositionDatum { venue, position, kind, opened_at }` as `Data`. -/
def positionDatum (held position : ByteString) (kind : Data) : Data :=
  Data.Constr 0 [Data.B held, Data.B position, kind, Data.I 1_000]

/-- An output at a script address with `datum` and `value`. -/
def atScript (h : ByteString) (value : Value) (datum : OutputDatum) : TxOut :=
  { txOutAddress := scriptAddress h
    txOutValue := value
    txOutDatum := datum
    txOutReferenceScript := none }

/-- An output at a **key** address: never a legal destination for a position. -/
def atKey (key : ByteString) (value : Value) : TxOut :=
  { txOutAddress := address (vkCredential key)
    txOutValue := value
    txOutDatum := .NoOutputDatum
    txOutReferenceScript := none }

/-- The venue's pool output: the treasury's value at the venue's script. -/
def poolOutput (value : Value) : TxOut := atScript poolHash value .NoOutputDatum

/-- An output at the adapter's address - a position UTxO or a position
continuation. -/
def labelledAdapterOutput (datum : OutputDatum) (value : Value) : TxOut :=
  atScript adapterHash value datum

/-- The venue's position asset: `qty` of `LP` under `lp_policy`. -/
def lp (qty : Int) : Value := tokenValue lpPolicy "LP" qty

/-- The prelude's `None` as `Data`: `Constr 1 []`. -/
def noneData : Data := Data.Constr 1 []

/-- The handler's own redeemer: `()`. Both bodies receive `Data` and never read
it. -/
def unitRedeemer : Redeemer := Data.Constr 0 []

/-- Aiken's `interval.everything`: `Interval { lower_bound: -inf (inclusive),
upper_bound: +inf (inclusive) }`. Never read on either path. -/
def everythingRange : Data :=
  Data.Constr 0
    [ Data.Constr 0 [Data.Constr 0 [], Data.Constr 1 []]
    , Data.Constr 0 [Data.Constr 2 [], Data.Constr 1 []] ]

/-- `RegisterCredential { credential, deposit: Never }`:
`Constr 0 [credential, Constr 1 []]`. -/
def registerCertificate (h : ByteString) : TxCert :=
  TxCert.TxCertRegStaking (scriptCredential h) none

/-- `UnregisterCredential { credential, refund: Never }`:
`Constr 1 [credential, Constr 1 []]`. -/
def unregisterCertificate (h : ByteString) : TxCert :=
  TxCert.TxCertUnRegStaking (scriptCredential h) none

/-! # `treasury_venue_bound` - the wallet spender -/

namespace Bound

/-! ## Parameters and the two runs -/

/-- Run the compiled bound on `ctx`, applying the four parameters as `Data`:
`wallet` (a `Script` credential), `wallet_token_name`, `adapter`, and `venues`
(the allow-list, a Plutus list of `Venue`). -/
def runWith (venues : Data) (ctx : ScriptContext) :=
  cekExecuteProgram boundValidator
    [ toTerm (scriptCredential walletHash), toTerm walletTokenName
    , toTerm adapterHash, toTerm venues, toTerm ctx ] 5000000

/-- The handler run with the deployment's allow-list. -/
def run (ctx : ScriptContext) := runWith (Data.List [venue]) ctx

/-- The compiled bound **accepts** `ctx` under an explicit allow-list (halts with
unit). -/
def acceptsWith (venues : Data) (ctx : ScriptContext) : Prop :=
  runWith venues ctx = .Halt (.VCon Const.Unit)

/-- The compiled bound **rejects** `ctx` under an explicit allow-list. -/
def rejectsWith (venues : Data) (ctx : ScriptContext) : Prop :=
  ¬ acceptsWith venues ctx

/-- The compiled bound **accepts** `ctx` (halts with unit). -/
def accepts (ctx : ScriptContext) : Prop := acceptsWith (Data.List [venue]) ctx

/-- The compiled bound **rejects** `ctx`. -/
def rejects (ctx : ScriptContext) : Prop := ¬ accepts ctx

/-! ## The fixture -/

/-- `WalletDatum { spenders, depositors }` as `Data`, with `ownHash` mapped to
the canonical stateless marker `0` and no depositors. -/
def walletDatumFor (ownHash : ByteString) : Data :=
  Data.Constr 0 [Data.Map [(Data.B ownHash, Data.I 0)], Data.Map []]

/-- The wallet datum a deployed bound expects: its own entry, stateless. -/
def walletDatum : Data := walletDatumFor boundHash

/-- The wallet UTxO's value: ada plus exactly one wallet NFT (what `has_nft`
demands of the UTxO the guard reads). -/
def walletValue : Value := withToken walletHash walletTokenName 1

/-- The wallet UTxO at `wallet`, with `datum` and `value`. The bound's own guard
reads it on both the input and the output leg. -/
def walletOutputAt (datum : OutputDatum) (value : Value) : TxOut :=
  { txOutAddress := scriptAddress walletHash
    txOutValue := value
    txOutDatum := datum
    txOutReferenceScript := none }

/-- The wallet UTxO the bound is deployed against. -/
def walletOutput : TxOut := walletOutputAt (.OutputDatum walletDatum) walletValue

/-- The wallet UTxO as an input: the leg `own_withdrawal_data_in` reads. -/
def walletInput : TxInInfo :=
  { txInInfoOutRef := ref 0, txInInfoResolved := walletOutput }

/-- The position the venue hands back: at the adapter's address, labelled with
the venue, carrying the venue's LP token. -/
def returnedPosition : TxOut :=
  labelledAdapterOutput (.OutputDatum (positionDatum poolHash lpPolicy dexKind)) (lp 100)

/-- The bound's `TxInfo`: the wallet UTxO spent, the withdraw-0 that runs this
script, and `outputs`. -/
def boundTxInfo (outputs : List TxOut) : TxInfo :=
  { txInfoInputs := [walletInput]
    txInfoReferenceInputs := []
    txInfoOutputs := outputs
    txInfoFee := 0
    txInfoMint := []
    txInfoTxCerts := []
    txInfoWdrl := [(scriptCredential boundHash, 0)]
    txInfoValidRange := everythingRange
    txInfoSignatories := []
    txInfoRedeemers := []
    txInfoData := []
    txInfoId := txId
    txInfoVotes := []
    txInfoProposalProcedures := []
    txInfoCurrentTreasuryAmount := noneData
    txInfoTreasuryDonation := noneData }

/-- A context whose script info is the bound's own reward credential: the only
purpose the withdraw body answers. -/
def boundCtx (outputs : List TxOut) : ScriptContext :=
  { scriptContextTxInfo := boundTxInfo outputs
    scriptContextRedeemer := unitRedeemer
    scriptContextScriptInfo := .RewardingScript (scriptCredential boundHash) }

/-! ## The accepted spend -/

/-- The accepted spend: the allow-listed venue is funded and its position comes
back to the adapter, labelled, while the wallet UTxO survives stateless. -/
def fundedCtx : ScriptContext :=
  boundCtx [walletOutput, poolOutput (adaOnly 40_000_000), returnedPosition]

/-- **Completeness.** Funding an allow-listed venue with that venue's position
returned to the adapter - labelled with the venue and carrying its position
asset - is accepted. This is the twin that keeps every refusal below from being
vacuous. -/
theorem funding_a_venue_with_the_position_returned_accepts : accepts fundedCtx := by
  blaster

/-! ## The rule is conditional and per-venue -/

/-- A spend that touches no venue: the bound is this transaction's business only
when a venue is paid, so the treasury's other flows compose with it. -/
def touchesNoVenueCtx : ScriptContext :=
  boundCtx [walletOutput, atKey operatorHash (adaOnly 5_000_000)]

/-- **Completeness (conditional rule).** A spend that funds no allow-listed venue
is accepted: the funding rule is conditional, and an ordinary spend is outside
this bound's business. -/
theorem a_spend_that_touches_no_venue_accepts : accepts touchesNoVenueCtx := by
  blaster

/-- Value sent to a script that is *not* on the allow-list: this bound does not
know that script, so it has nothing to say about it. -/
def unapprovedVenueCtx : ScriptContext :=
  boundCtx [walletOutput, atScript otherPoolHash (adaOnly 40_000_000) .NoOutputDatum]

/-- **Completeness (the boundary of the rule).** Funding a script that is not on
the allow-list is accepted *by this bound*: refusing it is the wallet's recipient
allow-list's job, and the delegate's for positions. Stated here so the boundary
is pinned, not assumed. -/
theorem an_unapproved_venue_is_invisible_to_this_bound_accepts :
    accepts unapprovedVenueCtx := by
  blaster

/-- **Completeness (per-venue).** Both venues are allow-listed and only the first
is funded: the second is not demanded, because the rule is evaluated per venue
rather than over the list as a whole. The context is `fundedCtx` unchanged; only
the allow-list parameter grows. -/
theorem funding_one_venue_does_not_demand_anothers_position_accepts :
    acceptsWith (Data.List [venue, otherVenue]) fundedCtx := by
  blaster

/-! ## Refusals: the funding rule -/

/-- The accepted spend with the adapter output dropped: the venue was funded and
nothing came back. -/
def noPositionAtTheAdapterCtx : ScriptContext :=
  boundCtx [walletOutput, poolOutput (adaOnly 40_000_000)]

/-- **Robustness.** Funding an allow-listed venue with no position at the adapter
is rejected: an adapter that exists but received nothing is not "a position we
cannot see", it is no position, and `position_returned` fails the transaction
rather than returning `False`. -/
theorem funding_with_no_position_at_the_adapter_rejected :
    rejects noPositionAtTheAdapterCtx := by
  blaster

/-- The accepted spend with the adapter output's inline label replaced by no
datum at all. -/
def unlabelledPositionCtx : ScriptContext :=
  boundCtx
    [ walletOutput, poolOutput (adaOnly 40_000_000)
    , labelledAdapterOutput .NoOutputDatum (lp 100) ]

/-- **Robustness.** A position that lost its label is rejected: `position_label`
requires an inline `PositionDatum`, and an unlabelled adapter output is a
rejection, not an exception. -/
theorem funding_with_an_unlabelled_adapter_output_rejected :
    rejects unlabelledPositionCtx := by
  blaster

/-- The accepted spend with the position at the operator's **key** address
instead of the adapter. -/
def positionAtAKeyAddressCtx : ScriptContext :=
  boundCtx [walletOutput, poolOutput (adaOnly 40_000_000), atKey operatorHash (lp 100)]

/-- **Robustness.** A position that landed at a key address is rejected: the
venue's position must come back to the adapter, and a key address is not the
adapter. -/
theorem funding_with_the_position_at_a_key_address_rejected :
    rejects positionAtAKeyAddressCtx := by
  blaster

/-- The accepted spend with the adapter output labelled but carrying none of the
venue's position asset. -/
def positionAssetMissingCtx : ScriptContext :=
  boundCtx
    [ walletOutput, poolOutput (adaOnly 40_000_000)
    , labelledAdapterOutput (.OutputDatum (positionDatum poolHash lpPolicy dexKind))
        (adaOnly 2_000_000) ]

/-- **Robustness.** A labelled adapter output carrying none of the venue's
position asset is rejected: the label alone is not a position. -/
theorem funding_with_the_position_asset_missing_rejected :
    rejects positionAssetMissingCtx := by
  blaster

/-- The accepted spend with the label naming a venue that is not on the
allow-list. -/
def labelNamesAnotherVenueCtx : ScriptContext :=
  boundCtx
    [ walletOutput, poolOutput (adaOnly 40_000_000)
    , labelledAdapterOutput (.OutputDatum (positionDatum otherPoolHash lpPolicy dexKind))
        (lp 100) ]

/-- **Robustness.** A position labelled with a venue the deployment does not
recognise is rejected: the label must name an allow-listed venue, so a position
cannot be relabelled into the treasury's books. -/
theorem funding_with_the_label_naming_another_venue_rejected :
    rejects labelNamesAnotherVenueCtx := by
  blaster

/-- The accepted spend with the label claiming the venue is a lending market
while the allow-list says it is a DEX pool. -/
def labelClaimsTheWrongKindCtx : ScriptContext :=
  boundCtx
    [ walletOutput, poolOutput (adaOnly 40_000_000)
    , labelledAdapterOutput (.OutputDatum (positionDatum poolHash lpPolicy lendingKind))
        (lp 100) ]

/-- **Robustness.** A label claiming a kind the allow-list does not is rejected:
the rule returns `False` rather than failing, because the datum decodes and the
label simply is not one this deployment recognises. -/
theorem funding_with_the_label_claiming_the_wrong_kind_rejected :
    rejects labelClaimsTheWrongKindCtx := by
  blaster

/-! ## Refusals: the stateless wallet guard -/

/-- The accepted spend with the wallet **output**'s own entry rewritten from the
canonical `0` to another value. -/
def rewrittenWalletDatumCtx : ScriptContext :=
  boundCtx
    [ walletOutputAt
        (.OutputDatum (Data.Constr 0 [Data.Map [(Data.B boundHash, Data.I 42)], Data.Map []]))
        walletValue
    , poolOutput (adaOnly 40_000_000), returnedPosition ]

/-- **Robustness (statelessness).** A wallet output whose `spenders` entry for
this script is no longer the canonical `0` is rejected: the guard reads *both*
legs, so a spend cannot rewrite the script's own data. -/
theorem a_rewritten_wallet_datum_rejected : rejects rewrittenWalletDatumCtx := by
  blaster

/-- The accepted spend with the wallet output's datum keyed by another hash
instead of the bound's own. -/
def unlistedOwnHashCtx : ScriptContext :=
  boundCtx
    [ walletOutputAt (.OutputDatum (walletDatumFor otherPoolHash)) walletValue
    , poolOutput (adaOnly 40_000_000), returnedPosition ]

/-- **Robustness (keying).** A wallet datum whose `spenders` map does not list
this script's own hash is rejected: the guard looks its entry up by its own hash,
so a script's configuration cannot be silently swapped. -/
theorem a_wallet_datum_not_listing_this_script_rejected :
    rejects unlistedOwnHashCtx := by
  blaster

/-- The accepted spend with the wallet output's value reduced to ada, so the
UTxO is no longer NFT-bearing. -/
def walletOutputWithoutTheNftCtx : ScriptContext :=
  boundCtx
    [ walletOutputAt (.OutputDatum walletDatum) (adaOnly 2_000_000)
    , poolOutput (adaOnly 40_000_000), returnedPosition ]

/-- **Robustness (identification).** A wallet UTxO that lost the wallet NFT is
not the UTxO the guard reads, so the transaction is rejected: the wallet's own
NFT is what names the UTxO the delegated scripts' data lives on. -/
theorem a_wallet_output_without_the_wallet_nft_rejected :
    rejects walletOutputWithoutTheNftCtx := by
  blaster

/-! ## The wrapper's purpose dispatch -/

/-- The accepted spend invoked under the **spend** purpose instead. -/
def spendPurposeCtx : ScriptContext :=
  { fundedCtx with scriptContextScriptInfo := .SpendingScript (ref 0) none }

/-- **Robustness (the wrapper).** The accepted spend under the **spend** purpose
is rejected: the script answers only `RewardingScript`, so the spend purpose
takes `else(_) { fail }`. The context differs from
`funding_a_venue_with_the_position_returned_accepts` in exactly
`scriptContextScriptInfo`. -/
theorem spend_purpose_rejected : rejects spendPurposeCtx := by
  blaster

/-- The accepted spend invoked under the **mint** purpose instead. -/
def mintPurposeCtx : ScriptContext :=
  { fundedCtx with scriptContextScriptInfo := .MintingScript adapterHash }

/-- **Robustness (the wrapper).** The accepted spend under the **mint** purpose
is rejected by the same dispatch. -/
theorem mint_purpose_rejected : rejects mintPurposeCtx := by
  blaster

/-! ## The deployment guard (the `publish` arm) -/

/-- A **certificate**-purpose context: the publish arm runs on `cert`, with the
wallet UTxO written as `outputs`. -/
def publishCtxWith (cert : TxCert) (outputs : List TxOut) : ScriptContext :=
  { scriptContextTxInfo := { boundTxInfo outputs with txInfoTxCerts := [cert] }
    scriptContextRedeemer := unitRedeemer
    scriptContextScriptInfo := .CertifyingScript 0 cert }

/-- The accepted registration: the certificate registers the bound's own
credential, the wallet datum lists it stateless, and the allow-list is
well formed. -/
def registrationCtx : ScriptContext :=
  publishCtxWith (registerCertificate boundHash) [walletOutput]

/-- **Completeness (deployment).** Registering this script's credential - which
is what makes it runnable as a withdraw-0 - is accepted when the wallet datum
carries the canonical stateless marker for it and the allow-list is well formed.
This is the twin that keeps the three malformed allow-lists below attributable. -/
theorem registration_accepts : accepts registrationCtx := by
  blaster

/-- **Robustness (deployment).** A registration whose allow-list has a venue with
an **empty** position policy is rejected: such a venue can never hand a position
back, so the funding rule could never be satisfied for it. Only the `venues`
parameter differs from `registration_accepts`. -/
theorem a_venue_with_an_empty_position_policy_rejected :
    rejectsWith (Data.List [venueData poolHash "" dexKind]) registrationCtx := by
  blaster

/-- **Robustness (deployment).** A registration whose allow-list has a venue
claiming the **adapter's own hash** is rejected: paying that "venue" is paying
the adapter, so the funding rule would pass with the treasury's own value. -/
theorem a_venue_claiming_the_adapter_rejected :
    rejectsWith (Data.List [venueData adapterHash lpPolicy dexKind]) registrationCtx := by
  blaster

/-- **Robustness (deployment).** A registration whose allow-list lists the same
venue **twice** is rejected: a duplicate would make the rule's attribution
ambiguous. -/
theorem a_duplicate_venue_rejected :
    rejectsWith (Data.List [venue, venue]) registrationCtx := by
  blaster

/-- The accepted registration with the certificate naming a credential the wallet
datum does not list. -/
def unlistedCredentialCtx : ScriptContext :=
  publishCtxWith (registerCertificate otherPoolHash) [walletOutput]

/-- **Robustness (deployment).** A registration whose certificate names a
credential the wallet's `spenders` map does not list is rejected: the guard reads
the *certificate's* credential, so a registration cannot vouch for a script the
wallet never configured. -/
theorem a_registration_for_an_unlisted_credential_rejected :
    rejects unlistedCredentialCtx := by
  blaster

end Bound

/-! # `treasury_venue_delegate` - the adapter's registered logic -/

namespace Delegate

/-! ## Parameters and the two runs -/

/-- Run the compiled delegate on `ctx`, applying the five parameters as `Data`:
`wallet` (a `Script` credential), `settings_policy`, `settings_token_name`,
`adapter`, and `venues`. -/
def runWith (venues : Data) (ctx : ScriptContext) :=
  cekExecuteProgram delegateValidator
    [ toTerm (scriptCredential walletHash), toTerm settingsPolicy
    , toTerm settingsTokenName, toTerm adapterHash, toTerm venues, toTerm ctx ] 5000000

/-- The handler run with the deployment's allow-list. -/
def run (ctx : ScriptContext) := runWith (Data.List [venue]) ctx

/-- The compiled delegate **accepts** `ctx` (halts with unit). -/
def accepts (ctx : ScriptContext) : Prop := run ctx = .Halt (.VCon Const.Unit)

/-- The compiled delegate **rejects** `ctx`. -/
def rejects (ctx : ScriptContext) : Prop := ¬ accepts ctx

/-! ## The fixture -/

/-- A registry: a Plutus `Map` from a validator's own hash to its registered
delegate's hash. `decode_registry` demands strictly ascending 28-byte keys and
28-byte values. -/
def registryOf (entries : List (Data × Data)) : Data := Data.Map entries

/-- `SettingsDatum { current, next = None, next_apply = None }` as `Data`: the
registry is the opaque `current` value. -/
def settingsDatumOf (registry : Data) : Data :=
  Data.Constr 0 [registry, noneData, noneData]

/-- A settings UTxO as a **reference input**: at `policy`'s own script address,
holding only ada plus the settings NFT (`has_nft_strict`), with an inline
`SettingsDatum`. -/
def settingsRefInput (policy : ByteString) (index : Int) (registry : Data) : TxInInfo :=
  { txInInfoOutRef := ref index
    txInInfoResolved :=
      { txOutAddress := scriptAddress policy
        txOutValue := withToken policy settingsTokenName 1
        txOutDatum := .OutputDatum (settingsDatumOf registry)
        txOutReferenceScript := none } }

/-- The registry the deployment runs against: the adapter maps to this
delegate. -/
def registry : Data := registryOf [(Data.B adapterHash, Data.B delegateHash)]

/-- The settings instance the parameters name. -/
def settingsRef : TxInInfo := settingsRefInput settingsPolicy 9 registry

/-- The position UTxO being spent: at the adapter's own script address, so
`delegated_items` reports it to this delegate. -/
def adapterInput : TxInInfo :=
  { txInInfoOutRef := ref 1
    txInInfoResolved :=
      { txOutAddress := scriptAddress adapterHash
        txOutValue := lp 100
        txOutDatum := .OutputDatum (positionDatum poolHash lpPolicy dexKind)
        txOutReferenceScript := none } }

/-- A script UTxO the registry does **not** point at: a use of somebody else's
forwarder, which delegates nothing to this delegate. -/
def foreignInput : TxInInfo :=
  { txInInfoOutRef := ref 2
    txInInfoResolved :=
      { txOutAddress := scriptAddress otherPoolHash
        txOutValue := adaOnly 2_000_000
        txOutDatum := .NoOutputDatum
        txOutReferenceScript := none } }

/-- The position coming home to the treasury's own wallet. -/
def positionComesHomeToTheWallet : TxOut := atScript walletHash (lp 100) .NoOutputDatum

/-- The delegate's `TxInfo`: the adapter's position UTxO spent, the settings
instance as a reference input, the delegate's own withdraw-0 (the ledger requires
it for the reward purpose to run), and the position coming home to the wallet. -/
def baseTxInfo : TxInfo :=
  { txInfoInputs := [adapterInput]
    txInfoReferenceInputs := [settingsRef]
    txInfoOutputs := [positionComesHomeToTheWallet]
    txInfoFee := 0
    txInfoMint := []
    txInfoTxCerts := []
    txInfoWdrl := [(scriptCredential delegateHash, 0)]
    txInfoValidRange := everythingRange
    txInfoSignatories := []
    txInfoRedeemers := []
    txInfoData := []
    txInfoId := txId
    txInfoVotes := []
    txInfoProposalProcedures := []
    txInfoCurrentTreasuryAmount := noneData
    txInfoTreasuryDonation := noneData }

/-- A context whose script info is the delegate's own reward credential: the only
purpose the withdraw body answers. -/
def delegateCtxWith (txInfo : TxInfo) : ScriptContext :=
  { scriptContextTxInfo := txInfo
    scriptContextRedeemer := unitRedeemer
    scriptContextScriptInfo := .RewardingScript (scriptCredential delegateHash) }

/-- The accepted spend: the adapter's position UTxO is spent with the registered
delegate's own withdrawal running, and the position comes home to the wallet. -/
def walletCtx : ScriptContext := delegateCtxWith baseTxInfo

/-- **Completeness.** A spend of the adapter's position UTxO is accepted when the
transaction writes the position to the treasury's own wallet. The delegate's own
withdrawal is present in `txInfoWdrl` (the ledger requires it) yet is *not* a
delegated item - the registry maps the adapter to this delegate, not the delegate
to itself - which is exactly why the accepted context passes
`items.withdrawals == []`. -/
theorem position_returning_to_the_wallet_accepts : accepts walletCtx := by
  blaster

/-- The accepted spend with the position staying at the adapter, still
labelled. -/
def positionKeptAtTheAdapterCtx : ScriptContext :=
  delegateCtxWith
    { baseTxInfo with
      txInfoOutputs :=
        [labelledAdapterOutput (.OutputDatum (positionDatum poolHash lpPolicy dexKind))
          (lp 100)] }

/-- **Completeness.** The position may stay at the adapter - redeploying into the
same venue - as long as the adapter output stays labelled. -/
theorem position_kept_at_the_adapter_accepts :
    accepts positionKeptAtTheAdapterCtx := by
  blaster

/-- The accepted spend with the position sent to the allow-listed venue's
script. -/
def positionSentToTheVenueCtx : ScriptContext :=
  delegateCtxWith { baseTxInfo with txInfoOutputs := [poolOutput (lp 100)] }

/-- **Completeness.** The position may go to an allow-listed venue: redeploying
into the same pool is a legal move for the treasury's value. -/
theorem position_sent_to_an_allow_listed_venue_accepts :
    accepts positionSentToTheVenueCtx := by
  blaster

/-- The accepted spend with the position sent to the operator's **key**
address. -/
def positionAtAKeyAddressCtx : ScriptContext :=
  delegateCtxWith { baseTxInfo with txInfoOutputs := [atKey operatorHash (lp 100)] }

/-- **Robustness (the headline invariant).** A position sent to a key address is
rejected: no operator, signer or script can take custody of a treasury position,
because a key address is never a legal destination. -/
theorem position_sent_to_a_key_address_rejected :
    rejects positionAtAKeyAddressCtx := by
  blaster

/-- The accepted spend with the position sent to a script that is not on the
allow-list. -/
def positionSentToAnUnapprovedScriptCtx : ScriptContext :=
  delegateCtxWith
    { baseTxInfo with txInfoOutputs := [atScript otherPoolHash (lp 100) .NoOutputDatum] }

/-- **Robustness.** A position sent to a script the deployment does not
recognise is rejected: an unapproved venue cannot receive treasury value. -/
theorem position_sent_to_an_unapproved_script_rejected :
    rejects positionSentToAnUnapprovedScriptCtx := by
  blaster

/-- The accepted spend with the adapter output carrying no label. -/
def adapterOutputWithoutItsLabelCtx : ScriptContext :=
  delegateCtxWith { baseTxInfo with txInfoOutputs := [atScript adapterHash (lp 100) .NoOutputDatum] }

/-- **Robustness.** An adapter output that lost its label is rejected: every
adapter output stays labelled, so a position cannot shed its identity while it
sits at the adapter. -/
theorem an_adapter_output_that_lost_its_label_rejected :
    rejects adapterOutputWithoutItsLabelCtx := by
  blaster

/-- The accepted spend with the adapter output labelled with another venue. -/
def adapterOutputLabelledWithAnotherVenueCtx : ScriptContext :=
  delegateCtxWith
    { baseTxInfo with
      txInfoOutputs :=
        [labelledAdapterOutput (.OutputDatum (positionDatum otherPoolHash lpPolicy dexKind))
          (lp 100)] }

/-- **Robustness.** An adapter output labelled with a venue the deployment does
not recognise is rejected: the label must name an allow-listed venue with that
venue's own position policy. -/
theorem an_adapter_output_labelled_with_another_venue_rejected :
    rejects adapterOutputLabelledWithAnotherVenueCtx := by
  blaster

/-- The accepted spend with the adapter output labelled as a lending market while
the allow-list says the venue is a DEX pool. -/
def adapterOutputLabelledWithTheWrongKindCtx : ScriptContext :=
  delegateCtxWith
    { baseTxInfo with
      txInfoOutputs :=
        [labelledAdapterOutput (.OutputDatum (positionDatum poolHash lpPolicy lendingKind))
          (lp 100)] }

/-- **Robustness.** An adapter output whose label claims a kind the allow-list
does not is rejected: the label is checked against the venue's full entry, not
just its hash. -/
theorem an_adapter_output_labelled_with_the_wrong_kind_rejected :
    rejects adapterOutputLabelledWithTheWrongKindCtx := by
  blaster

/-! ## Refusals: the delegated kinds -/

/-- The accepted spend with a token minted under the **adapter's** policy, which
the registry maps to this delegate - so the mint is a delegated item. -/
def delegatedMintCtx : ScriptContext :=
  delegateCtxWith
    { baseTxInfo with
      txInfoMint := [(Data.B adapterHash, Data.Map [(Data.B "LP", Data.I 1)])] }

/-- **Robustness (the forced forwarder's caveat).** A mint under a policy the
registry points at this delegate is rejected: the forwarder admits a mint once
this logic runs, so an ignored kind would pass unchecked. -/
theorem a_delegated_mint_rejected : rejects delegatedMintCtx := by
  blaster

/-- The accepted spend with a withdrawal at the **adapter's** reward credential
added: the registry maps it to this delegate, so it is a delegated item. The
delegate's own withdrawal is listed first, keeping the map in ascending-byte key
order. -/
def delegatedWithdrawalCtx : ScriptContext :=
  delegateCtxWith
    { baseTxInfo with
      txInfoWdrl :=
        [(scriptCredential adapterHash, 0), (scriptCredential delegateHash, 0)] }

/-- **Robustness.** A withdrawal at a credential the registry points at this
delegate is rejected: a delegated withdrawal is not silently ignored. -/
theorem a_delegated_withdrawal_rejected : rejects delegatedWithdrawalCtx := by
  blaster

/-- The accepted spend with a certificate for the **adapter's** credential
added. -/
def delegatedCertificateCtx : ScriptContext :=
  delegateCtxWith
    { baseTxInfo with txInfoTxCerts := [registerCertificate adapterHash] }

/-- **Robustness.** A certificate whose credential the registry points at this
delegate is rejected. -/
theorem a_delegated_certificate_rejected : rejects delegatedCertificateCtx := by
  blaster

/-- The accepted spend with a vote cast by the **adapter's** credential
added. -/
def delegatedVoteCtx : ScriptContext :=
  delegateCtxWith
    { baseTxInfo with
      txInfoVotes := [(Voter.CommitteeVoter (scriptCredential adapterHash), [])] }

/-- **Robustness.** A vote whose voter credential the registry points at this
delegate is rejected. -/
theorem a_delegated_vote_rejected : rejects delegatedVoteCtx := by
  blaster

/-- The accepted spend with the position UTxO replaced by a script UTxO the
registry does not point at: nothing at all is delegated to this delegate. -/
def nothingDelegatedCtx : ScriptContext :=
  delegateCtxWith { baseTxInfo with txInfoInputs := [foreignInput] }

/-- **Robustness (vacuity).** A transaction that delegates *nothing* to this
delegate is rejected - `delegated_to` fails the transaction rather than returning
all-empty lists: a delegate built for another settings instance cannot pass
vacuously. -/
theorem nothing_delegated_to_this_delegate_rejected :
    rejects nothingDelegatedCtx := by
  blaster

/-! ## Refusals: the registry read -/

/-- The accepted spend with the settings reference input removed. -/
def missingRegistryReferenceCtx : ScriptContext :=
  delegateCtxWith { baseTxInfo with txInfoReferenceInputs := [] }

/-- **Robustness.** With no settings reference input the registry cannot be read,
so the transaction is rejected: the delegate's configuration is the settings
instance's, and it is never guessed. -/
theorem missing_registry_reference_rejected :
    rejects missingRegistryReferenceCtx := by
  blaster

/-- The accepted spend with the settings instance's `current` value replaced by
an integer. -/
def malformedRegistryCtx : ScriptContext :=
  delegateCtxWith
    { baseTxInfo with
      txInfoReferenceInputs := [settingsRefInput settingsPolicy 9 (Data.I 0)] }

/-- **Robustness.** A settings instance whose `current` is not registry-shaped is
rejected: `decode_registry` casts with `expect`, so a malformed registry fails the
transaction rather than resolving to an empty map. -/
theorem malformed_registry_rejected : rejects malformedRegistryCtx := by
  blaster

/-- The accepted spend with the registry's value shortened to five bytes. -/
def shortDelegateCtx : ScriptContext :=
  delegateCtxWith
    { baseTxInfo with
      txInfoReferenceInputs :=
        [settingsRefInput settingsPolicy 9 (registryOf [(Data.B adapterHash, Data.B "short")])] }

/-- **Robustness.** A registry value that is not a 28-byte script hash is
rejected: `decode_registry` checks every value's length, so a malformed delegate
cannot be looked up. -/
theorem short_delegate_rejected : rejects shortDelegateCtx := by
  blaster

/-! ## The wrapper's purpose dispatch and the registration guard -/

/-- The accepted spend invoked under the **spend** purpose instead. -/
def spendPurposeCtx : ScriptContext :=
  { walletCtx with scriptContextScriptInfo := .SpendingScript (ref 1) none }

/-- **Robustness (the wrapper).** The accepted spend under the **spend** purpose
is rejected: the delegate answers only `RewardingScript`, so the spend purpose
takes `else(_) { fail }`. The context differs from
`position_returning_to_the_wallet_accepts` in exactly
`scriptContextScriptInfo`. -/
theorem spend_purpose_rejected : rejects spendPurposeCtx := by
  blaster

/-- The accepted spend invoked under the **mint** purpose instead. -/
def mintPurposeCtx : ScriptContext :=
  { walletCtx with scriptContextScriptInfo := .MintingScript adapterHash }

/-- **Robustness (the wrapper).** The accepted spend under the **mint** purpose
is rejected by the same dispatch. -/
theorem mint_purpose_rejected : rejects mintPurposeCtx := by
  blaster

/-- A **certificate**-purpose context: the publish arm runs on `cert`. -/
def publishCtxWith (cert : TxCert) : ScriptContext :=
  { scriptContextTxInfo := { baseTxInfo with txInfoTxCerts := [cert] }
    scriptContextRedeemer := unitRedeemer
    scriptContextScriptInfo := .CertifyingScript 0 cert }

/-- **Completeness (registration).** A `RegisterCredential` certificate is
accepted unconditionally: a withdraw-0 script only runs once its credential is
registered, so the delegate has to admit its own registration - and it admits
*any* registration, which is why the guard is the treasury's wallet, not this
arm. -/
theorem registration_certificate_accepts :
    accepts (publishCtxWith (registerCertificate delegateHash)) := by
  blaster

/-- **Completeness (deregistration).** An `UnregisterCredential` certificate is
accepted too: nothing here depends on the credential staying registered, and
refusing it would leave a script nobody can ever remove. -/
theorem deregistration_certificate_accepts :
    accepts (publishCtxWith (unregisterCertificate delegateHash)) := by
  blaster

/-- **Robustness.** Any other certificate is rejected by the publish arm's
`_ -> False`: only the two registration kinds are this script's business. -/
theorem another_certificate_rejected :
    rejects
      (publishCtxWith
        (TxCert.TxCertDelegStaking (scriptCredential delegateHash)
          (Delegatee.DelegStake operatorHash))) := by
  blaster

end Delegate

end Formal.Treasury.Venue.Datum
