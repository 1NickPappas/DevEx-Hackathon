/-
Treasury apply - the permissionless settings-lifecycle authorizer, proved on the
compiled `withdraw` handler.

Properties about the compiled handler of `on-chain/validators/treasury_apply.ak`,
the withdraw-0 script a settings instance's `apply_auth` credential names. The
validator is a *parameterized* validator with a single parameter
(`settings_token_name`), so the compiled program has two top-level lambdas -

    \settings_token_name -> \ctx

- and the parameter is applied as `Data`. Its redeemer, account and transaction
are read out of `ctx` (`scriptContextRedeemer`, `scriptContextScriptInfo`), not
passed as CEK arguments. Note the arity: one parameter plus the context, where
`Formal/Treasury/Registry/Datum.lean` applies five parameters plus the context
and `Formal/Treasury/Settings/Datum.lean` four.

## The wrapper layer, which `aiken check` never reaches

`aiken build -u` dumps the *whole* compiled multivalidator once per purpose it
declares, and for this validator `artifacts/treasury_apply.treasury_apply.withdraw.uplc`
and `...else.uplc` are byte-identical (`plutus.json` gives both the hash
`0e3af38b…`). So the flat under test is the wrapper: the purpose dispatch plus
the `else(_) { fail }` arm, neither of which the Aiken tests can observe - they
call `treasury/apply.authorizes` directly. A context whose
`scriptContextScriptInfo` is not `RewardingScript` takes the `else` arm and
fails whatever the transaction looks like, which is why both accepted contexts
below are run under `RewardingScript (Script apply_hash)`, the reward credential
a withdraw-0 runs under on the ledger. `mint_purpose_rejected` and
`spend_purpose_rejected` pin that dispatch down: they reuse the accepted
creation and apply transactions unchanged and move only the script info, so a
rejection there can only come from the wrapper.

## The predicate: two self-identified branches

`treasury/apply.authorizes` is
`or { creates_settings_instance, applies_settings_instance }`
(`on-chain/lib/treasury/apply.ak`):

  * **creation.** exactly **one** output is a settings instance - an output at a
    *script* address whose value passes `has_nft_strict(output.value, s, name)`
    for that same address credential `s` - and the transaction mints `(s, name)`
    with quantity **`+1`** and no input already holds `(s, name)`. Tying the
    minted token to the output that receives it (not merely to "some token named
    `name`") is what keeps this about a birth, and the no-input-holds-it
    conjunct is what rules out a re-mint over a live instance.
  * **apply.** some input is a settings UTxO - address credential `Script(s)`
    whose value passes `has_nft_strict(_, s, name)` - and the `Spend` redeemer
    recorded for **that input's own reference** decodes as `Apply { .. }`.

Both branches are self-identified, never named: there is no settings policy
parameter (the instance pins `apply_auth = Script(this_hash)`, so this script's
hash is fixed before the instance exists - taking the policy as a parameter
would be the unsatisfiable cycle `s ← e ← s`).

## `Close` and `Propose` are refused by code, not by the credential

`is_apply_redeemer` casts the recorded redeemer with
`expect Apply { .. }: SpendRedeemer = data`, so a `Close` or a `Propose` **fails
the transaction** rather than returning `False`. `closeCtx` and `proposeCtx` are
the *apply* transaction with the redeemer swapped - a context the intended path
would accept - so their rejection is attributable to the redeemer and nothing
else. This is the authorizer's half of the fork's "a settings instance can never
be closed" guarantee; the settings validator's own `Close -> fail`
(`treasury/settings.validate_spend`) is the other.

## Fixture

The concrete contexts mirror `on-chain/lib/treasury/apply.test.ak` and the
library's apply fixture. Every association map lists its keys in the ledger's
canonical ascending-byte order: Aiken's `dict.get_or_else` early-exits once the
key under the cursor is `>=` the searched key, so an out-of-order map silently
resolves lookups to the default (quantities read `0`) and the theorems become
vacuous. `Value` and `Pairs` are Plutus association maps (`Data.Map`), not lists
of pairs.

> [!IMPORTANT]
> The prelude's `Option` wire encoding is `None = Constr 1 []`,
> `Some(x) = Constr 0 [x]` (NOT `None = 0`), the same order as the
> `CardanoLedgerApi` `IsData (Option a)` instance used here.

- Completeness: a launch that mints the one-shot token into a single
  self-identified settings output is accepted; and the transaction the
  DAO-authorised apply produces - a settings UTxO spent with an `Apply` redeemer
  - is accepted.
- Robustness:   the same launch with the token sent nowhere, re-minted over a
  live instance, or minted under a different policy than the receiving output's
  address credential is rejected; an apply with no settings input, with the
  `Apply` keyed to another purpose, with no redeemer recorded, or with the
  address credential and the token's policy disagreeing is rejected; `Close` and
  `Propose` on the settings UTxO are rejected; and the accepted launch and apply
  are rejected when the script is invoked under the mint or spend purpose
  (`else(_) { fail }`).

All statements are about these *concrete* contexts, not a universally quantified
rule; Blaster discharges them by symbolically executing the CEK machine on the
compiled bytecode. Each rejection twin is built from the accepted one, differing
in exactly the one field under test.
-/
import Blaster
import PlutusCore.UPLC
import CardanoLedgerApi.V3
import Formal.Common
import Formal.Treasury.Apply.Script

namespace Formal.Treasury.Apply.Datum

open PlutusCore.UPLC.Term (Program Const)
open PlutusCore.ByteString (ByteString)
open PlutusCore.Data (Data)
open CardanoLedgerApi.IsData.Class (IsData toTerm)
open CardanoLedgerApi.V3
  (Address Credential OutputDatum Redeemer ScriptContext ScriptInfo ScriptPurpose
   TxId TxInInfo TxOut TxOutRef TxInfo Value Withdrawals)
open Formal.Treasury.Apply.Script (withdrawValidator)
open PlutusCore.UPLC.CekMachine (cekExecuteProgram)

/-! ## The validator's parameter and the fixture's constants -/

/-- The settings instance's policy id: the script hash `s` both branches
self-identify an instance by (28 bytes). -/
def settingsPolicy : ByteString := "settings_policy_28_bytes_ok!"

/-- This script's own hash: the reward credential the withdraw-0 runs under, and
the hash a settings instance pins as `apply_auth` (28 bytes). -/
def applyHash : ByteString := "treasury_apply_hash_28_bytes"

/-- The `settings_token_name` parameter: the one-shot token an instance mints. -/
def settingsTokenName : ByteString := "treasury_settings"

/-- Another 28-byte script hash, used as a policy that is *not* the address
credential under test. -/
def otherPolicy : ByteString := "other_policy_28_bytes_long!!"

/-- The pending transaction's id (`txInfoId`; never read on this path). -/
def txId : ByteString := "tx_id_placeholder_32_bytes!!!!!!"

/-- The submitting wallet's key hash (a signatory; the authorizer is
permissionless and reads no signatory). -/
def submitterHash : ByteString := "submitter_vk_hash_28_bytes!!"

/-- The fee beneficiary's key hash (inside the settings datum; never read). -/
def beneficiaryHash : ByteString := "beneficiary_vk_hash_28_bytes"

/-- The `Apply` redeemer's `out_ix`: the continuation output is the first one. -/
def outIx : Int := 0

/-- The live policy's timelock (never read by the authorizer). -/
def applyDelay : Int := 60_000

/-- The live policy's fee rate (never read by the authorizer). -/
def feeRateBps : Int := 500

/-- The queued change's timelock (never read by the authorizer). -/
def nextApply : Int := 2_060_000

/-! ## The context's pieces -/

/-- A `VerificationKey` credential: `Constr 0 [B hash]`. -/
def vkCredential (h : ByteString) : Credential := .PubKeyCredential h

/-- A `Script` credential: `Constr 1 [B hash]`. -/
def scriptCredential (h : ByteString) : Credential := .ScriptCredential h

/-- An address with the given payment credential and no stake credential. -/
def address (c : Credential) : Address :=
  { addressCredential := c, addressStakingCredential := none }

/-- The settings UTxO's own reference: input index 1 of the pending transaction. -/
def ownRef : TxOutRef := { txOutRefId := txId, txOutRefIdx := 1 }

/-- The pubkey input's reference (index 2). -/
def spendRef : TxOutRef := { txOutRefId := txId, txOutRefIdx := 2 }

/-- `SpendRedeemer.Propose { out_ix }` = `Constr 0 [I out_ix]` (`Propose`, `Apply`
and `Close` are declared in that order, so the tags are 0, 1 and 2). -/
def proposeRedeemer : Redeemer := Data.Constr 0 [Data.I outIx]

/-- `SpendRedeemer.Apply { out_ix }` = `Constr 1 [I out_ix]`. -/
def applyRedeemer : Redeemer := Data.Constr 1 [Data.I outIx]

/-- `SpendRedeemer.Close` = `Constr 2 []`. -/
def closeRedeemer : Redeemer := Data.Constr 2 []

/-- The withdraw-0's own redeemer: `()`. The handler's `_redeemer` is `Data` and
never read. -/
def unitRedeemer : Redeemer := Data.Constr 0 []

/-! ## The settings datum (never read by the authorizer) -/

/-- `FeeTerms { beneficiary, rate_bps }` as `Data`
(`Constr 0 [<Credential>, I rate]`). -/
def feeTermsData (rateBps : Int) : Data :=
  Data.Constr 0 [IsData.toData (vkCredential beneficiaryHash), Data.I rateBps]

/-- `TreasurySettings { apply_delay, fee }` as `Data`. -/
def treasurySettingsData (delay : Int) : Data :=
  Data.Constr 0 [Data.I delay, feeTermsData feeRateBps]

/-- The datum an `Apply` consumes: `SettingsDatum { current, next = Some(...),
next_apply = Some(...) }`. The authorizer never reads it - `validate_apply` is
the single source of truth for the timelock and the queued value. -/
def pendingDatum : Data :=
  Data.Constr 0
    [ treasurySettingsData applyDelay
    , Data.Constr 0 [treasurySettingsData nextApply]
    , Data.Constr 0 [Data.I nextApply] ]

/-- The continuation datum the apply commits: `current` is the queued policy and
the pending slots are `None`. -/
def committedDatum : Data :=
  Data.Constr 0
    [treasurySettingsData nextApply, Data.Constr 1 [], Data.Constr 1 []]

/-! ## Values -/

/-- `qty` ada as a `Value` entry. The ada policy id is `""`, which sorts first
in canonical ascending-byte key order. -/
def ada (qty : Int) : Data × Data := (Data.B "", Data.Map [(Data.B "", Data.I qty)])

/-- A `Value` carrying exactly one `settings_token_name` under `policy`, plus
ada: the one-shot shape `has_nft_strict` demands (ada tolerated, every other
asset rejects). -/
def nftValue (policy : ByteString) : Value :=
  [ ada 2_000_000
  , (Data.B policy, Data.Map [(Data.B settingsTokenName, Data.I 1)]) ]

/-- The launch's mint: exactly one `settings_token_name` under `settingsPolicy`,
quantity `+1`. -/
def mintedValue : Value :=
  [(Data.B settingsPolicy, Data.Map [(Data.B settingsTokenName, Data.I 1)])]

/-- The withdrawal that runs this script: a withdraw-0 at the script's own
reward credential, exactly what a settings instance's
`apply_auth = Script(this_hash)` demands. Never read by `authorizes`. -/
def withdrawal : Withdrawals := [(scriptCredential applyHash, 0)]

/-- Aiken's `interval.everything`: `Interval { lower_bound: -inf (inclusive),
upper_bound: +inf (inclusive) }` (`IntervalBoundType` is
`NegativeInfinity | Finite | PositiveInfinity`). Never read on this path. -/
def everythingRange : Data :=
  Data.Constr 0
    [ Data.Constr 0 [Data.Constr 0 [], Data.Constr 1 []]
    , Data.Constr 0 [Data.Constr 2 [], Data.Constr 1 []] ]

/-! ## Inputs and outputs -/

/-- A pubkey input: ada only, so it holds no settings token (the creation
branch's "no input already carries it" conjunct). -/
def pubkeyInput : TxInInfo :=
  { txInInfoOutRef := spendRef
    txInInfoResolved :=
      { txOutAddress := address (vkCredential submitterHash)
        txOutValue := [ada 5_000_000]
        txOutDatum := .NoOutputDatum
        txOutReferenceScript := none } }

/-- A settings UTxO with the address credential and the token's policy moved
independently, at `ownRef`, with the instance's live inline datum. A settings
instance is exactly the case where both policies are the same. -/
def settingsInputAt (credPolicy nftPolicy : ByteString) : TxInInfo :=
  { txInInfoOutRef := ownRef
    txInInfoResolved :=
      { txOutAddress := address (scriptCredential credPolicy)
        txOutValue := nftValue nftPolicy
        txOutDatum := .OutputDatum pendingDatum
        txOutReferenceScript := none } }

/-- The settings UTxO both branches identify an instance by: the instance's own
script address plus the one-shot token under that same policy. -/
def settingsInput : TxInInfo := settingsInputAt settingsPolicy settingsPolicy

/-- A settings output at `policy`'s own script address carrying the one-shot
token under that same policy - the self-consistent shape the creation branch
demands. -/
def settingsOutput (policy : ByteString) : TxOut :=
  { txOutAddress := address (scriptCredential policy)
    txOutValue := nftValue policy
    txOutDatum := .OutputDatum committedDatum
    txOutReferenceScript := none }

/-- An output that *receives* the token but is not a settings instance: it sits
at a pubkey address, so there is no script hash to self-identify by. -/
def pubkeyOutput : TxOut :=
  { txOutAddress := address (vkCredential submitterHash)
    txOutValue := nftValue settingsPolicy
    txOutDatum := .NoOutputDatum
    txOutReferenceScript := none }

/-! ## The transactions under test -/

/-- The launch's `TxInfo`: a pubkey input, the one settings output receiving the
`+1` mint of the instance's one-shot token, and the withdraw-0 that runs this
script. -/
def creationTxInfo : TxInfo :=
  { txInfoInputs := [pubkeyInput]
    txInfoReferenceInputs := []
    txInfoOutputs := [settingsOutput settingsPolicy]
    txInfoFee := 0
    txInfoMint := mintedValue
    txInfoTxCerts := []
    txInfoWdrl := withdrawal
    txInfoValidRange := everythingRange
    txInfoSignatories := [submitterHash]
    txInfoRedeemers := []
    txInfoData := []
    txInfoId := txId
    txInfoVotes := []
    txInfoProposalProcedures := []
    txInfoCurrentTreasuryAmount := Data.Constr 1 []
    txInfoTreasuryDonation := Data.Constr 1 [] }

/-- The apply's `TxInfo`: the settings UTxO spent, the continuation output
carrying the token onward, the settings input's own `Spend` redeemer, and the
withdraw-0. Nothing is minted (an apply is not a birth). -/
def applyTxInfoWith (redeemer : Redeemer) : TxInfo :=
  { txInfoInputs := [settingsInput]
    txInfoReferenceInputs := []
    txInfoOutputs := [settingsOutput settingsPolicy]
    txInfoFee := 0
    txInfoMint := []
    txInfoTxCerts := []
    txInfoWdrl := withdrawal
    txInfoValidRange := everythingRange
    txInfoSignatories := [submitterHash]
    txInfoRedeemers := [(ScriptPurpose.Spending ownRef, redeemer)]
    txInfoData := []
    txInfoId := txId
    txInfoVotes := []
    txInfoProposalProcedures := []
    txInfoCurrentTreasuryAmount := Data.Constr 1 []
    txInfoTreasuryDonation := Data.Constr 1 [] }

/-! ## The contexts under test -/

/-- A context whose script info is the withdraw-0's own reward credential: the
only purpose this script answers. -/
def rewardingCtx (txInfo : TxInfo) : ScriptContext :=
  { scriptContextTxInfo := txInfo
    scriptContextRedeemer := unitRedeemer
    scriptContextScriptInfo := .RewardingScript (scriptCredential applyHash) }

/-- The creation context: a launch that mints the instance's one-shot token and
hands it to a single self-identified settings output, run as the withdraw-0. -/
def creationCtx : ScriptContext := rewardingCtx creationTxInfo

/-- The same launch, invoked under the **mint** purpose instead - the tempting
confusion, since the creation branch is about a mint. The wrapper's
`else(_) { fail }` refuses it. -/
def mintPurposeCtx : ScriptContext :=
  { creationCtx with scriptContextScriptInfo := .MintingScript settingsPolicy }

/-- The apply context with the settings input's own `Spend` redeemer set to
`redeemer`; everything else is held fixed. -/
def applyCtxWith (redeemer : Redeemer) : ScriptContext :=
  rewardingCtx (applyTxInfoWith redeemer)

/-- The context the DAO-authorised apply produces: a self-identified settings
UTxO spent with an `Apply` redeemer. -/
def applyCtx : ScriptContext := applyCtxWith applyRedeemer

/-- The same transaction with a `Propose` redeemer. -/
def proposeCtx : ScriptContext := applyCtxWith proposeRedeemer

/-- The same transaction with a `Close` redeemer: a context the apply path would
accept, so its rejection is the redeemer cast and nothing else. -/
def closeCtx : ScriptContext := applyCtxWith closeRedeemer

/-- The same apply transaction, invoked under the **spend** purpose instead: the
script deployed as the settings validator. The wrapper refuses it. -/
def spendPurposeCtx : ScriptContext :=
  { applyCtx with
    scriptContextScriptInfo := .SpendingScript ownRef (some pendingDatum) }

/-- The launch with the token minted but sent to an output no branch can
self-identify (a pubkey address). -/
def noReceivingOutputCtx : ScriptContext :=
  rewardingCtx { creationTxInfo with txInfoOutputs := [pubkeyOutput] }

/-- The launch with a live instance's UTxO already holding the token: a re-mint,
not a birth. -/
def reMintCtx : ScriptContext :=
  rewardingCtx { creationTxInfo with txInfoInputs := [settingsInput] }

/-- The launch whose receiving output is self-consistent for `otherPolicy` while
the token is minted under `settingsPolicy`: the mint and the output disagree. -/
def otherPolicyOutputCtx : ScriptContext :=
  rewardingCtx { creationTxInfo with txInfoOutputs := [settingsOutput otherPolicy] }

/-- The apply shape with no settings input spent at all. -/
def noSettingsInputCtx : ScriptContext :=
  rewardingCtx
    { (applyTxInfoWith applyRedeemer) with
      txInfoInputs := [pubkeyInput]
      txInfoRedeemers := [(ScriptPurpose.Spending spendRef, applyRedeemer)] }

/-- The apply with its `Apply` redeemer keyed to *another* purpose: matching by
presence alone would let any apply elsewhere stand in for the instance's. -/
def otherPurposeRedeemerCtx : ScriptContext :=
  rewardingCtx
    { (applyTxInfoWith applyRedeemer) with
      txInfoRedeemers := [(ScriptPurpose.Spending spendRef, applyRedeemer)] }

/-- The apply with the settings input spent but no redeemer recorded for it. -/
def noRedeemerCtx : ScriptContext :=
  rewardingCtx { (applyTxInfoWith applyRedeemer) with txInfoRedeemers := [] }

/-- The apply whose input sits at the settings policy's address but carries the
token under `otherPolicy`: the two halves disagree. -/
def credentialMismatchCtx : ScriptContext :=
  rewardingCtx
    { (applyTxInfoWith applyRedeemer) with
      txInfoInputs := [settingsInputAt settingsPolicy otherPolicy] }

/-- The apply whose input carries the token under `settingsPolicy` but sits at
another policy's address: the mirror image. -/
def policyMismatchCtx : ScriptContext :=
  rewardingCtx
    { (applyTxInfoWith applyRedeemer) with
      txInfoInputs := [settingsInputAt otherPolicy settingsPolicy] }

/-! ## Running the compiled handler -/

/-- Run the compiled handler on `ctx`, applying the validator's single parameter
as `Data` (`settings_token_name`), then the `ScriptContext`. -/
def runWith (name : ByteString) (ctx : ScriptContext) :=
  cekExecuteProgram withdrawValidator [toTerm name, toTerm ctx] 5000000

/-- The handler run with the validator's nominal parameter. -/
def run (ctx : ScriptContext) := runWith settingsTokenName ctx

/-- The compiled validator **accepts** `ctx` (halts with unit). -/
def accepts (ctx : ScriptContext) : Prop := run ctx = .Halt (.VCon Const.Unit)

/-- The compiled validator **rejects** `ctx`. -/
def rejects (ctx : ScriptContext) : Prop := ¬ accepts ctx

/-! ## Theorems -/

/-- **Completeness (creation path).** A launch that mints the instance's
one-shot token and hands it to a single self-identified settings output is
accepted: the launch is born an instance, and the withdraw-0 admits it. -/
theorem creation_accepts : accepts creationCtx := by
  blaster

/-- **Completeness (apply path).** The transaction the DAO-authorised apply
produces is accepted: a self-identified settings UTxO spent with an `Apply`
redeemer. This is the twin that keeps the redeemer refusals below from being
vacuous - a context every branch rejects would prove nothing. -/
theorem apply_accepts : accepts applyCtx := by
  blaster

/-- **Robustness.** A `Close` on a settings UTxO is rejected: the recorded
redeemer is cast with `expect Apply { .. }`, so a `Close` fails the transaction
rather than slipping through as "some settings input was spent". `closeCtx` is
the accepted apply with only the redeemer swapped. -/
theorem close_rejected : rejects closeCtx := by
  blaster

/-- **Robustness.** A `Propose` on a settings UTxO is rejected by the same cast:
only the transaction that actually *applies* the queued change is authorized. -/
theorem propose_rejected : rejects proposeCtx := by
  blaster

/-- **Robustness (the wrapper).** The accepted launch invoked under the **mint**
purpose is rejected: the script answers only `RewardingScript`, so the mint
purpose takes `else(_) { fail }`. The context differs from `creation_accepts`
in exactly `scriptContextScriptInfo`. -/
theorem mint_purpose_rejected : rejects mintPurposeCtx := by
  blaster

/-- **Robustness (the wrapper).** The accepted apply invoked under the **spend**
purpose is rejected: the script can never stand in for the settings validator it
authorizes. The context differs from `apply_accepts` in exactly
`scriptContextScriptInfo`. -/
theorem spend_purpose_rejected : rejects spendPurposeCtx := by
  blaster

/-- **Robustness.** A mint with no output a branch can self-identify is
rejected: the creation branch must not degrade into "some token with this name
was minted". -/
theorem mint_without_receiving_output_rejected : rejects noReceivingOutputCtx := by
  blaster

/-- **Robustness.** A re-mint over a live instance is rejected: an input already
holds the one-shot token, so this is not a birth. -/
theorem re_mint_over_live_instance_rejected : rejects reMintCtx := by
  blaster

/-- **Robustness.** A token minted under a policy other than the receiving
output's own address credential is rejected: the mint and the output must
agree. -/
theorem mint_tied_to_other_policys_output_rejected : rejects otherPolicyOutputCtx := by
  blaster

/-- **Robustness.** An apply that spends no settings input is rejected: there is
nothing for the apply branch to bind the approval to. -/
theorem no_settings_input_rejected : rejects noSettingsInputCtx := by
  blaster

/-- **Robustness.** An `Apply` redeemer keyed to another purpose is rejected:
the approval is bound to the settings input's *own* reference. -/
theorem apply_redeemer_for_another_purpose_rejected : rejects otherPurposeRedeemerCtx := by
  blaster

/-- **Robustness.** A settings input spent with no redeemer recorded for it is
rejected. -/
theorem no_redeemer_recorded_rejected : rejects noRedeemerCtx := by
  blaster

/-- **Robustness.** An input at the settings policy's address carrying the token
under a different policy is rejected: an instance is the *pair*, not either
half. -/
theorem credential_is_not_the_nft_policy_rejected : rejects credentialMismatchCtx := by
  blaster

/-- **Robustness.** The mirror image - the token under the settings policy at
another policy's address - is rejected. -/
theorem nft_policy_is_not_the_credential_rejected : rejects policyMismatchCtx := by
  blaster

end Formal.Treasury.Apply.Datum
