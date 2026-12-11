/-
Treasury bounds change - the DAO poll candidate, proved on the compiled
`withdraw` handler.

Properties about the compiled handler of
`on-chain/validators/treasury_bounds_effect.ak`, the effect one deployed
instance per proposed bounds value: it is listed in the poll's `results`, and
the poll executes it through the settings contract's delayed-apply `Propose`.
The validator is a *parameterized* validator with three parameters
(`proposal_policy`, `settings_token_name`, `expected`), so the compiled program
has four top-level lambdas -

    \proposal_policy -> \settings_token_name -> \expected -> \ctx

- and the parameters are applied as `Data`. Its redeemer, account and transaction
are read out of `ctx` (`scriptContextRedeemer`, `scriptContextScriptInfo`), not
passed as CEK arguments. Note the arity: three parameters plus the context,
where `Formal/Treasury/Registry/Datum.lean` applies five parameters plus the
context and `Formal/Treasury/Settings/Datum.lean` four.

## The wrapper layer, which `aiken check` never reaches

`aiken build -u` dumps the *whole* compiled multivalidator once per purpose it
declares, and for this validator
`artifacts/treasury_bounds_effect.treasury_bounds_effect.withdraw.uplc` and
`...else.uplc` are byte-identical (`plutus.json` gives both the hash
`465cc516…`). So the flat under test is the wrapper: the purpose dispatch plus
the `else(_) { fail }` arm, neither of which the Aiken tests can observe - they
call `treasury/bounds_effect.authorizes` directly. A context whose
`scriptContextScriptInfo` is not `RewardingScript` takes the `else` arm and
fails whatever the transaction looks like, which is why the accepted context
below is run under `RewardingScript (Script effect_hash)`. `spend_purpose_rejected`
and `mint_purpose_rejected` pin that dispatch down: they reuse the accepted
transaction unchanged and move only the script info, so a rejection there can
only come from the wrapper.

## The predicate: `authorizes`, two independent conjuncts

The withdraw body is

    expect Script(own_hash) = account
    authorizes(proposal_policy, own_hash, settings_token_name, expected, self)

(`on-chain/validators/treasury_bounds_effect.ak`), and
`treasury/bounds_effect.authorizes` is

    and { am_i_the_winner(proposal_policy, own_hash, self),
          proposes_expected(self, settings_token_name, expected) }

  * **the DAO named this script the winner.** `am_i_the_winner`
    (`contracts_library/dao/proposal/effect.ak`) demands *exactly one* input that
    is a poll - a quantity-`1` token under `proposal_policy`
    (`has_any_nft`) *and* the payment credential `Script(proposal_policy)` -
    whose `EndProposal { winner: Some(w) }` redeemer has `w == own_hash`. Zero or
    two polls, another winner, no winner, or a non-`EndProposal` redeemer all
    return `False`.
  * **the transaction writes exactly the pinned value.**
    `proposes_expected` first self-identifies the settings instance among the
    spent inputs (`settings_instance`), then filters the outputs for settings
    continuations and casts the single one it finds. `settings_utxo` identifies
    an instance by a *pair*: a **script** address whose payment credential is
    some hash `s`, and a value passing `has_nft_strict(_, s, settings_token_name)`
    - exactly that one token under `s`, ada tolerated. Either half alone is
    insufficient and both are pinned below: the credential alone would match any
    script input (`rejects_a_script_input_without_the_nft`), the token alone any
    UTxO that happens to hold the settings NFT (`rejects_the_nft_at_a_pubkey_address`),
    and they must agree on `s`
    (`rejects_a_script_input_whose_nft_is_under_another_policy`).
    `settings_token_name` is a parameter, not a constant, so
    `rejects_a_settings_utxo_with_another_token_name` pins that the NFT name is
    read from it.

The instance is found **at run time**, never pinned at compile time: the
settings instance's hash depends on its `propose_auth = Script(this_hash)`,
while this script's hash would depend on the instance's hash - `s ← e ← s`, a
cycle with no deployable fixed point. `expect Some(instance) = ...` is the point
of the search: a transaction that changes no self-identifying settings UTxO is
refused (`rejects_when_no_settings_utxo_is_spent`).

`expected` is the other thing pinned at compile time, one deployment per voted
value. The equality `settings.next == Some(expected)` is why
`rejects_when_the_continuation_value_differs` matters: the poll is bound to the
value the community actually voted on, not to "some bounds change". `None`
proposes nothing and is refused; a *second* NFT-bearing settings output is
refused by the `expect [continuation] = ...` pattern rather than letting a decoy
carry the pinned value while the real `Propose` writes something else
(`rejects_a_decoy_continuation`).

## Fixture

The concrete contexts mirror `on-chain/lib/treasury/bounds_effect.test.ak`.
Every association map lists its keys in the ledger's canonical order: Aiken's
`dict.get_or_else` early-exits once the key under the cursor is `>=` the
searched key, so an out-of-order map silently resolves lookups to the default
and the theorems become vacuous. `Value` and `Pairs` are Plutus association maps
(`Data.Map`), not lists of pairs; `txInfoRedeemers` is a `Data.Map` keyed by
`ScriptPurpose`, so a `Spending` entry is `Constr 1 [Constr 0 [B txid, I index]]`.

> [!IMPORTANT]
> The prelude's `Option` wire encoding is `None = Constr 1 []`,
> `Some(x) = Constr 0 [x]` (NOT `None = 0`), the same order as the
> `CardanoLedgerApi` `IsData (Option a)` instance used here: `SettingsDatum.next`
> is `Constr 0 [expected]` for `Some(expected)` and `Constr 1 []` for `None`,
> and `ProposalRedeemer.EndProposal { winner: Some(h) }` is
> `Constr 5 [Constr 0 [B h]]` (`EndProposal` is the sixth arm, tag 5).

- Completeness: a closure naming this script the winner whose single settings
  continuation carries exactly the pinned `expected` is accepted; and the same
  closure is still accepted when a *foreign* script input (a script credential
  without the NFT under that same policy) comes first, because the search must
  keep looking rather than take the first script input it sees.
- Robustness:   the same closure with a different value queued, with another
  script winning, with no winner, with nothing proposed (`None`), with a decoy
  second settings continuation, or with the continuation at a different
  instance is rejected; a closure that spends no settings UTxO at all is
  rejected; a settings-shaped input without the NFT under `settings_policy`, a
  settings NFT sitting at a pubkey address, a script input whose NFT is under
  another policy, a settings UTxO whose token name differs from the parameter,
  and a continuation without an inline datum are rejected; and the accepted
  closure is rejected when the script is invoked under the spend or mint purpose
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
import Formal.Treasury.BoundsEffect.Script

namespace Formal.Treasury.BoundsEffect.Datum

open PlutusCore.UPLC.Term (Program Const)
open PlutusCore.ByteString (ByteString)
open PlutusCore.Data (Data)
open CardanoLedgerApi.IsData.Class (IsData toTerm)
open CardanoLedgerApi.V3
  (Address Credential OutputDatum Redeemer ScriptContext ScriptInfo ScriptPurpose
   TxId TxInInfo TxOut TxOutRef TxInfo Value Withdrawals)
open Formal.Treasury.BoundsEffect.Script (withdrawValidator)
open PlutusCore.UPLC.CekMachine (cekExecuteProgram)

/-! ## The validator's parameters and the fixture's constants -/

/-- The `proposal_policy` parameter: the proposal validator's own hash, pinned at
compile time so transaction data cannot forge an approving poll (28 bytes). -/
def proposalPolicy : ByteString := "proposal_policy_28_bytes!!"

/-- The settings instance's policy id: the hash the effect self-identifies it by
(28 bytes). -/
def settingsPolicy : ByteString := "settings_policy_28_bytes_ok!"

/-- This script's own hash: the withdrawal credential it runs under, the winner
an approving poll must name, and a settings instance's `propose_auth` (28 bytes). -/
def effectHash : ByteString := "bounds_effect_hash_28_bytes"

/-- Another 28-byte script hash, used as a *losing* candidate's hash and as a
different instance's policy. -/
def otherHash : ByteString := "other_effect_hash_28_bytes!"

/-- The `settings_token_name` parameter: the settings instance's one-shot NFT. -/
def settingsTokenName : ByteString := "settings"

/-- A *different* token name (never the settings NFT): pins that the parameter is
read rather than a constant baked into the compiled code. -/
def partnerTokenName : ByteString := "settings2"

/-- The proposal NFT's asset name (the poll's one-shot token). -/
def proposalName : ByteString := "PROP"

/-- The fee beneficiary's key hash (inside the pinned value; never read by any
check, but part of the value the community voted on). -/
def beneficiaryHash : ByteString := "beneficiary_vk_hash_28_bytes"

/-- The submitting wallet's key hash: used only to build the pubkey address that
holds the settings NFT in one rejection twin. -/
def ownerHash : ByteString := "owner_vk_hash_28_bytes_long!!"

/-- The pending transaction's id (`txInfoId`; never read on this path). -/
def txId : ByteString := "tx_id_placeholder_32_bytes!!!!!!"

/-- The poll's tally deadline (milliseconds). Never read by this authorizer. -/
def tallyEnd : Int := 6_500

/-- `treasury/settings.min_apply_delay`: 1 minute, in milliseconds. The pinned
value's apply delay. -/
def pinnedApplyDelay : Int := 60_000

/-- Twice the floor: the value a *different* proposal would pin. -/
def otherApplyDelay : Int := 120_000

/-- The pinned value's fee rate, in basis points. -/
def feeRateBps : Int := 500

/-! ## The pinned value (the `expected` parameter) -/

/-- `FeeTerms { beneficiary, rate_bps }` as `Data`: a `VerificationKey`
beneficiary (`Constr 0 [B hash]`) and the rate. -/
def feeTermsData : Data :=
  Data.Constr 0 [Data.Constr 0 [Data.B beneficiaryHash], Data.I feeRateBps]

/-- `TreasurySettings { apply_delay, fee }` as `Data`. -/
def treasurySettingsData (delay : Int) : Data :=
  Data.Constr 0 [Data.I delay, feeTermsData]

/-- The value this deployment is pinned to: what the community voted for. -/
def expectedValue : Data := treasurySettingsData pinnedApplyDelay

/-- A different `TreasurySettings`: same shape, another delay. -/
def otherValue : Data := treasurySettingsData otherApplyDelay

/-! ## The context's pieces -/

/-- A `VerificationKey` credential: `Constr 0 [B hash]`. -/
def vkCredential (h : ByteString) : Credential := .PubKeyCredential h

/-- A `Script` credential: `Constr 1 [B hash]`. -/
def scriptCredential (h : ByteString) : Credential := .ScriptCredential h

/-- An address with the given payment credential and no stake credential. -/
def address (c : Credential) : Address :=
  { addressCredential := c, addressStakingCredential := none }

/-- `from_script(h)`: the script address `settings_utxo` and the continuation
filter both compare against. -/
def scriptAddress (h : ByteString) : Address := address (scriptCredential h)

/-- The output reference of the UTxO at input index `index`. -/
def ref (index : Int) : TxOutRef := { txOutRefId := txId, txOutRefIdx := index }

/-- `qty` ada as a `Value` entry. The ada policy id is `""`, which sorts first in
canonical ascending-byte order. -/
def ada (qty : Int) : Data × Data := (Data.B "", Data.Map [(Data.B "", Data.I qty)])

/-- A settings instance's value: the one-shot NFT (exactly 1) under `policy`,
plus ada. `has_nft_strict` tolerates ada and rejects every other asset. -/
def nftValue (policy name : ByteString) : Value :=
  [ada 2_000_000, (Data.B policy, Data.Map [(Data.B name, Data.I 1)])]

/-- The settings instance's value under the nominal parameters. -/
def settingsNftValue : Value := nftValue settingsPolicy settingsTokenName

/-- Ada only: a script input that holds no token at all. -/
def adaOnlyValue : Value := [ada 5_000_000]

/-- The proposal NFT under `proposal_policy`. -/
def proposalNftValue : Value :=
  [(Data.B proposalPolicy, Data.Map [(Data.B proposalName, Data.I 1)])]

/-- `Some(d)` in the prelude's `Option` encoding: `Constr 0 [d]`. -/
def someData (d : Data) : Data := Data.Constr 0 [d]

/-- `None` in the prelude's `Option` encoding: `Constr 1 []`. -/
def noneData : Data := Data.Constr 1 []

/-- `SettingsDatum { current, next, next_apply }` as `Data`, with `next_apply`
`None`. `proposes_expected` reads only `next`. -/
def settingsDatumData (current next : Data) : Data :=
  Data.Constr 0 [current, next, noneData]

/-! ## Redeemers -/

/-- `ProposalRedeemer.EndProposal { winner: Some(h) }` = `Constr 5 [Constr 0 [B h]]`
(`Cosign`, `AcceptDraft`, `RejectDraft`, `EndVotingStage`, `TallyVotes`,
`EndProposal` are declared in that order, so the tags are 0-5). -/
def endProposalRedeemer (winner : ByteString) : Redeemer :=
  Data.Constr 5 [Data.Constr 0 [Data.B winner]]

/-- `ProposalRedeemer.EndProposal { winner: None }` = `Constr 5 [Constr 1 []]`. -/
def noWinnerRedeemer : Redeemer := Data.Constr 5 [Data.Constr 1 []]

/-- The withdraw-0's own redeemer: `()`. The handler's `_redeemer` is `Data` and
never read. -/
def unitRedeemer : Redeemer := Data.Constr 0 []

/-! ## The poll's datum (never read by this authorizer) -/

/-- `ProposalThresholds { create, cosign, accept, vote, execute }` as `Data`. -/
def proposalThresholdsData : Data :=
  Data.Constr 0 [Data.I 100, Data.I 50, Data.I 100, Data.I 10, Data.I 200]

/-- `ProposalTimingConfig { draft_length, voting_length, tally_length }` as `Data`. -/
def proposalTimingData : Data :=
  Data.Constr 0 [Data.I 1_000, Data.I 2_000, Data.I 3_000]

/-- The closing poll's `ProposalDatum { thresholds, timing_config, start_time,
status, results }` as `Data`, `status = Tally { votes: [0, 250] }`, this script
and the losing candidate both listed. Read only as *presence* - the poll is
identified by its value and credential, never by its datum. -/
def tallyDatum : Data :=
  Data.Constr 0
    [ proposalThresholdsData
    , proposalTimingData
    , Data.I 500
    , Data.Constr 2 [Data.List [Data.I 0, Data.I 250]]
    , Data.List [Data.B otherHash, Data.B effectHash] ]

/-! ## Inputs -/

/-- A poll UTxO at the proposal policy's own script address, carrying the NFT,
at index 0. -/
def proposalInput : TxInInfo :=
  { txInInfoOutRef := ref 0
    txInInfoResolved :=
      { txOutAddress := scriptAddress proposalPolicy
        txOutValue := proposalNftValue
        txOutDatum := .OutputDatum tallyDatum
        txOutReferenceScript := none } }

/-- A settings UTxO: at `credPolicy`'s script address, carrying `value`, at
`ref`. `settings_utxo` demands *both* halves - the credential is one, the NFT
under `s` is the other. -/
def settingsInputAt (credPolicy : ByteString) (value : Value) (r : TxOutRef) : TxInInfo :=
  { txInInfoOutRef := r
    txInInfoResolved :=
      { txOutAddress := scriptAddress credPolicy
        txOutValue := value
        txOutDatum := .OutputDatum (settingsDatumData expectedValue noneData)
        txOutReferenceScript := none } }

/-- The settings UTxO the `Propose` spends: the instance's own script address and
its own one-shot NFT - the pair `settings_utxo` identifies an instance by. -/
def settingsInput : TxInInfo := settingsInputAt settingsPolicy settingsNftValue (ref 1)

/-- A script input that is *not* a settings UTxO: a script credential, but no
NFT under that same policy. The search must skip it. -/
def foreignScriptInput : TxInInfo := settingsInputAt otherHash adaOnlyValue (ref 2)

/-- A UTxO carrying the settings NFT but at a **pubkey** address: the token alone
does not name an instance. -/
def pubkeyInputHoldingTheNft : TxInInfo :=
  { txInInfoOutRef := ref 3
    txInInfoResolved :=
      { txOutAddress := address (vkCredential ownerHash)
        txOutValue := settingsNftValue
        txOutDatum := .OutputDatum (settingsDatumData expectedValue noneData)
        txOutReferenceScript := none } }

/-! ## Outputs -/

/-- The settings continuation at `policy`'s script address, carrying the
one-shot NFT under `policy` and `datum`. -/
def settingsOutputAt (policy : ByteString) (datum : OutputDatum) : TxOut :=
  { txOutAddress := scriptAddress policy
    txOutValue := nftValue policy settingsTokenName
    txOutDatum := datum
    txOutReferenceScript := none }

/-- The continuation the `Propose` writes: at the instance's own address, inline
`SettingsDatum { current = expected, next, next_apply = None }`. -/
def continuation (next : Data) : TxOut :=
  settingsOutputAt settingsPolicy (.OutputDatum (settingsDatumData expectedValue next))

/-- The same continuation written at a *different* instance's address (and
carrying its NFT under that other policy): the identified instance has no
continuation at all. -/
def foreignContinuation : TxOut :=
  { txOutAddress := scriptAddress otherHash
    txOutValue := nftValue otherHash settingsTokenName
    txOutDatum := .OutputDatum (settingsDatumData expectedValue (someData expectedValue))
    txOutReferenceScript := none }

/-! ## The transaction under test -/

/-- A poll closure's `TxInfo`: `inputs` spent, `outputs` written, `redeemer`
recorded for the poll's own reference, the poll's one-shot token burned, the
withdraw-0 that runs this script, and a validity range after the tally deadline.
Everything else is empty (`TxInfo`'s option-valued fields are the prelude's
`None`, `Constr 1 []`). -/
def closureTxInfo (inputs : List TxInInfo) (outputs : List TxOut) (redeemer : Redeemer) : TxInfo :=
  { txInfoInputs := inputs
    txInfoReferenceInputs := []
    txInfoOutputs := outputs
    txInfoFee := 0
    txInfoMint :=
      [(Data.B proposalPolicy, Data.Map [(Data.B proposalName, Data.I (-1))])]
    txInfoTxCerts := []
    txInfoWdrl := [(scriptCredential effectHash, 0)]
    txInfoValidRange :=
      Data.Constr 0
        [ Data.Constr 0 [Data.Constr 1 [Data.I tallyEnd], Data.Constr 1 []]
        , Data.Constr 0 [Data.Constr 2 [], Data.Constr 1 []] ]
    txInfoSignatories := []
    txInfoRedeemers := [(ScriptPurpose.Spending (ref 0), redeemer)]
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
    scriptContextScriptInfo := .RewardingScript (scriptCredential effectHash) }

/-- The closure with the nominal winner: `inputs` spent, `outputs` written. -/
def closureCtx (inputs : List TxInInfo) (outputs : List TxOut) : ScriptContext :=
  rewardingCtx (closureTxInfo inputs outputs (endProposalRedeemer effectHash))

/-- The accepted closure: the DAO names this script the winner and the single
settings continuation queues exactly the pinned value. -/
def pinnedValueCtx : ScriptContext :=
  closureCtx [proposalInput, settingsInput] [continuation (someData expectedValue)]

/-- The same closure with a *foreign* script input first: a script credential
without the NFT under that same policy is not a settings UTxO, so the search, not
the position, is what identifies the instance. -/
def foreignInputFirstCtx : ScriptContext :=
  closureCtx
    [proposalInput, foreignScriptInput, settingsInput]
    [continuation (someData expectedValue)]

/-- The same closure with a different `TreasurySettings` queued: same shape,
another delay. -/
def differentValueCtx : ScriptContext :=
  closureCtx [proposalInput, settingsInput] [continuation (someData otherValue)]

/-- The same closure naming a different candidate instead. -/
def anotherWinnerCtx : ScriptContext :=
  rewardingCtx
    (closureTxInfo [proposalInput, settingsInput]
      [continuation (someData expectedValue)] (endProposalRedeemer otherHash))

/-- The same closure whose poll declares no winner. -/
def noWinnerCtx : ScriptContext :=
  rewardingCtx
    (closureTxInfo [proposalInput, settingsInput]
      [continuation (someData expectedValue)] noWinnerRedeemer)

/-- The same closure queueing nothing: `next = None`. -/
def nothingProposedCtx : ScriptContext :=
  closureCtx [proposalInput, settingsInput] [continuation noneData]

/-- The same closure with a *decoy* second settings output: the pattern
`expect [continuation]` must refuse two, not let the decoy carry the pinned
value. -/
def decoyContinuationCtx : ScriptContext :=
  closureCtx
    [proposalInput, settingsInput]
    [continuation (someData expectedValue), continuation (someData otherValue)]

/-- The same closure with no settings UTxO spent at all: there is no instance to
bind the change to. -/
def noSettingsUtxoCtx : ScriptContext :=
  closureCtx [proposalInput] [continuation (someData expectedValue)]

/-- The same closure whose continuation sits at another instance's address. -/
def continuationAtAnotherInstanceCtx : ScriptContext :=
  closureCtx [proposalInput, settingsInput] [foreignContinuation]

/-- The same closure whose settings-shaped input is at the instance's address but
carries no token under that policy: the credential alone is not identification. -/
def scriptInputWithoutNftCtx : ScriptContext :=
  closureCtx
    [proposalInput, settingsInputAt settingsPolicy adaOnlyValue (ref 1)]
    [continuation (someData expectedValue)]

/-- The same closure with the settings NFT at a pubkey address instead: the token
alone is not identification either. -/
def nftAtPubkeyCtx : ScriptContext :=
  closureCtx [proposalInput, pubkeyInputHoldingTheNft] [continuation (someData expectedValue)]

/-- The same closure whose script input carries the settings NFT under *another*
policy than its own credential: the pair must agree on `s`. -/
def nftPolicyMismatchCtx : ScriptContext :=
  closureCtx
    [proposalInput, settingsInputAt settingsPolicy (nftValue otherHash settingsTokenName) (ref 1)]
    [continuation (someData expectedValue)]

/-- The same closure whose settings UTxO names its token something other than the
`settings_token_name` parameter. -/
def wrongTokenNameCtx : ScriptContext :=
  closureCtx
    [proposalInput, settingsInputAt settingsPolicy (nftValue settingsPolicy partnerTokenName) (ref 1)]
    [continuation (someData expectedValue)]

/-- The same closure whose continuation carries a datum *hash* instead of an
inline datum: `expect InlineDatum` fails, and a continuation the effect cannot
read cannot be authorized. -/
def hashedContinuationCtx : ScriptContext :=
  closureCtx
    [proposalInput, settingsInput]
    [settingsOutputAt settingsPolicy (.OutputDatumHash otherHash)]

/-- The accepted closure invoked under the **spend** purpose instead: the
settings UTxO's own spend. The wrapper's `else(_) { fail }` refuses it. -/
def spendPurposeCtx : ScriptContext :=
  { pinnedValueCtx with
    scriptContextScriptInfo :=
      .SpendingScript (ref 1) (some (settingsDatumData expectedValue noneData)) }

/-- The accepted closure invoked under the **mint** purpose instead. The wrapper
refuses it. -/
def mintPurposeCtx : ScriptContext :=
  { pinnedValueCtx with scriptContextScriptInfo := .MintingScript settingsPolicy }

/-! ## Running the compiled handler -/

/-- Run the compiled handler on `ctx`, applying the validator's three parameters
as `Data` (`proposal_policy`, `settings_token_name`, `expected`), then the
`ScriptContext`. -/
def runWith (policy name : ByteString) (expected : Data) (ctx : ScriptContext) :=
  cekExecuteProgram withdrawValidator
    [toTerm policy, toTerm name, toTerm expected, toTerm ctx] 5000000

/-- The handler run with the validator's nominal parameters, including the pinned
`expected` value. -/
def run (ctx : ScriptContext) := runWith proposalPolicy settingsTokenName expectedValue ctx

/-- The compiled validator **accepts** `ctx` (halts with unit). -/
def accepts (ctx : ScriptContext) : Prop := run ctx = .Halt (.VCon Const.Unit)

/-- The compiled validator **rejects** `ctx`. -/
def rejects (ctx : ScriptContext) : Prop := ¬ accepts ctx

/-! ## Theorems -/

/-- **Completeness.** A closure that names this script the winner and whose
single settings continuation queues exactly the pinned value is accepted: the
poll is bound to the value the community actually voted on. -/
theorem pinned_value_accepts : accepts pinnedValueCtx := by
  blaster

/-- **Completeness (identification).** The same closure is still accepted when a
foreign script input comes first: identification is by the credential-plus-NFT
*pair*, so the search keeps looking instead of taking the first script input. -/
theorem foreign_script_input_first_accepts : accepts foreignInputFirstCtx := by
  blaster

/-- **Robustness.** The same closure queueing a different `TreasurySettings` is
rejected: `expected` is pinned per deployment, so a poll cannot write a value the
community did not vote on. -/
theorem different_value_rejected : rejects differentValueCtx := by
  blaster

/-- **Robustness.** The same closure naming another candidate the winner is
rejected: the approval is bound to *this* script's own hash. -/
theorem another_winner_rejected : rejects anotherWinnerCtx := by
  blaster

/-- **Robustness.** The same closure whose poll declares `EndProposal { winner:
None }` is rejected: a closure that executed nothing approves nothing. -/
theorem no_winner_rejected : rejects noWinnerCtx := by
  blaster

/-- **Robustness.** The same closure queueing nothing (`next = None`) is
rejected: `Some(expected)` does not match `None`. -/
theorem nothing_proposed_rejected : rejects nothingProposedCtx := by
  blaster

/-- **Robustness.** The same closure with a *decoy* second settings output is
rejected: exactly one NFT-bearing settings continuation is required, so a decoy
carrying the pinned value cannot stand in for the real write. -/
theorem decoy_continuation_rejected : rejects decoyContinuationCtx := by
  blaster

/-- **Robustness.** The same closure spending no settings UTxO at all is
rejected: the instance is found at run time, and `expect Some(instance)` fails
when nothing self-identifies. -/
theorem no_settings_utxo_rejected : rejects noSettingsUtxoCtx := by
  blaster

/-- **Robustness.** The same closure whose continuation sits at another
instance's address is rejected: the identified instance's own address is what
the continuation filter compares against. -/
theorem continuation_at_another_instance_rejected : rejects continuationAtAnotherInstanceCtx := by
  blaster

/-- **Robustness.** A settings-shaped input at the instance's address carrying no
token is rejected: the credential half alone would match any script input, and
`has_nft_strict` must hold for the *same* policy. -/
theorem script_input_without_the_nft_rejected : rejects scriptInputWithoutNftCtx := by
  blaster

/-- **Robustness.** The settings NFT at a pubkey address is rejected: the token
half alone would match any UTxO that happens to hold it, and the input must sit
at a **script** address. -/
theorem nft_at_a_pubkey_address_rejected : rejects nftAtPubkeyCtx := by
  blaster

/-- **Robustness.** A script input whose NFT is under a different policy than its
own credential is rejected: an instance is the *pair*, not either half. -/
theorem nft_policy_is_not_the_credential_rejected : rejects nftPolicyMismatchCtx := by
  blaster

/-- **Robustness.** A settings UTxO whose token is named something else is
rejected: `settings_token_name` is read from the parameter, not baked in. -/
theorem settings_token_name_is_read_rejected : rejects wrongTokenNameCtx := by
  blaster

/-- **Robustness.** A continuation carrying a datum hash instead of an inline
datum is rejected: `expect InlineDatum` fails, and a continuation the effect
cannot read cannot be authorized. -/
theorem hashed_continuation_rejected : rejects hashedContinuationCtx := by
  blaster

/-- **Robustness (the wrapper).** The accepted closure invoked under the **spend**
purpose is rejected: the script answers only `RewardingScript`, so the spend
purpose takes `else(_) { fail }`. The context differs from
`pinned_value_accepts` in exactly `scriptContextScriptInfo`. -/
theorem spend_purpose_rejected : rejects spendPurposeCtx := by
  blaster

/-- **Robustness (the wrapper).** The accepted closure invoked under the **mint**
purpose is rejected by the same dispatch. The context differs from
`pinned_value_accepts` in exactly `scriptContextScriptInfo`. -/
theorem mint_purpose_rejected : rejects mintPurposeCtx := by
  blaster

end Formal.Treasury.BoundsEffect.Datum
