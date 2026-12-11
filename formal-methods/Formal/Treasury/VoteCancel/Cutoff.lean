/-
Treasury vote cancel - the pre-deadline cancel lock (SPEND path).

Properties about the compiled `spend` handler of
`on-chain/validators/treasury_vote.ak` when the redeemer is
`VoteRedeemer.Cancel`. The handler reads the vote datum out of the
`ScriptContext`'s `SpendingScript` info, resolves the DAO settings from a
reference input, and calls
`treasury/vote_cancel.validate_vote_cancel(settings.proposal_validator,
cancel_cutoff, vote_datum, own_ref, self)`.

`treasury_vote` is a *parameterized* multivalidator (five parameters), so the
compiled handler has six top-level lambdas -

    \staked_token_policy -> \staked_token_name -> \settings_policy ->
    \settings_token_name -> \cancel_cutoff -> \ctx

- and the five parameters are applied as `Data`.

## The rule (the fork under test)

`validate_vote_cancel` (`on-chain/lib/treasury/vote_cancel.ak`) accepts iff all
three hold:

  * **authorization.** `is_authorized(datum.stake_owner, txInfoSignatories,
    txInfoWdrl)`. With the `VerificationKey` credential this fixture uses, the
    owner's hash must be a transaction signatory.
  * **NFT burned.** the vote's own input - located at the handler's `own_ref`
    (the `SpendingScript` output reference) - must be paid to a script address
    whose payment credential is `own_hash`, hold a unique NFT under `own_hash`,
    and that NFT must appear as `-1` in `txInfoMint`. (`get_unique_token_name`
    *fails the transaction* unless the vote input carries exactly one token
    under `own_hash`.)
  * **pre-deadline.** the proposal UTxO is located by the vote datum's
    `proposal` token name under `settings.proposal_validator` among the
    transaction's **reference inputs** - the same slot the vote mint requires
    the poll in (`dao/vote/mint.validate_mint_vote`), so a `Cancel` can read the
    poll's timing without spending it; it must carry an **inline**
    `ProposalDatum`, from
    which `voting_end = start_time + timing_config.draft_length +
    timing_config.voting_length` is computed. Then, with
    `expect Finite(upper) = validity_range.upper_bound.bound_type`, the rule
    requires **`upper < voting_end - cancel_cutoff`** - a strict inequality
    using the *upper* bound on purpose, so a transaction that could still land
    inside the final `cancel_cutoff` ms of the voting phase is rejected.

  Reading the poll as a *spent* input cannot work: a poll in its voting phase
  can only be spent with `EndVotingStage`, whose `lower >= voting_end`
  contradicts the guard's `upper < voting_end - cancel_cutoff`, so such a
  lookup admits no transaction at all.

## What the full spend context actually demands

(`get_dao_settings` -> `settings/utils.get_settings_datum`,
`find_proposal_input`, `nft_burned`.)

  * **Settings reference input.** a **reference** input holding **only** the
    settings NFT (`settings_token_name` under the validator's `settings_policy`)
    and ada, with an **inline** `SettingsDatum { current, next, next_apply }`
    whose `current` decodes as the DAO's own
    `DaoSettings { thresholds, timings, stake_validator, proposal_validator,
    vote_validator }`. `settings.proposal_validator` is then used as the
    proposal policy.
  * **Proposal reference input.** among `txInfoReferenceInputs`, an input
    holding **only** the proposal NFT (`datum.proposal` name under
    `settings.proposal_validator`) and ada, with an **inline** `ProposalDatum`.
    `find_proposal_input` **fails the transaction** if absent.
  * **Vote input / NFT.** the input at `own_ref` must be at `Script(own_hash)`,
    hold exactly one token under `own_hash` (quantity 1), and `txInfoMint` must
    carry that token at quantity `-1`.
  * **Signatory.** the vote datum's `stake_owner` (a `VerificationKey` here)
    must appear in `txInfoSignatories`.
  * **Validity bounds.** `validity_range.upper_bound.bound_type` must be
    `Finite`; the guard compares that finite `upper` against
    `voting_end - cancel_cutoff`.

## Fixture

One `mkCtx` parameterised **only** by the validity range's upper bound: the
vote datum, proposal, settings, NFT, signatory and lower bound are held
constant, so a rejection can only come from the cutoff comparison. Every
association map lists its keys in the ledger's canonical ascending-byte order
(Aiken's `dict.get_or_else`/`dict.pop` early-exit once the key under the cursor
is `>=` the searched key, so an out-of-order map silently resolves lookups to
the default and the theorems become vacuous). `Value`/`Pairs` are `Data.Map`,
never lists of pairs.

- Completeness: a cancel whose `upper` ends strictly before
  `voting_end - cancel_cutoff` is accepted.
- Robustness:   a cancel whose `upper` falls inside the final `cancel_cutoff`
  window is rejected, and so is one exactly at the boundary (strict `<`).

All statements are about these *concrete* contexts, not a universally
quantified rule; Blaster discharges them by symbolically executing the CEK
machine on the compiled bytecode.
-/
import Blaster
import PlutusCore.UPLC
import CardanoLedgerApi.V3
import CardanoLedgerApi.V1.Time
import Formal.Common
import Formal.Treasury.VoteCancel.Script

namespace Formal.Treasury.VoteCancel.Cutoff

open PlutusCore.UPLC.Term (Program Const)
open PlutusCore.ByteString (ByteString)
open PlutusCore.Data (Data)
open CardanoLedgerApi.IsData.Class (IsData toTerm)
open CardanoLedgerApi.V3
  (Address Credential OutputDatum Redeemer ScriptContext ScriptInfo TxId
   TxInInfo TxOut TxOutRef TxInfo Value)
open Formal.Treasury.VoteCancel.Script (voteSpendValidator)
open PlutusCore.UPLC.CekMachine (cekExecuteProgram)

/-! ## The validator's parameters and the fixture's constants -/

/-- The `staked_token_policy` parameter (never read on the `Cancel` path). -/
def stakedPolicy : ByteString := "staked_token_policy_28_bytes!"

/-- The `staked_token_name` parameter (never read on the `Cancel` path). -/
def stakedName : ByteString := "STK"

/-- The `settings_policy` parameter: the policy of the settings NFT the DAO
settings reference input is located by. -/
def settingsPolicy : ByteString := "settings_policy_28_bytes_lng"

/-- The `settings_token_name` parameter: the settings NFT's asset name. -/
def settingsName : ByteString := "dao_settings"

/-- The `cancel_cutoff` parameter: the final window (ms) of the voting phase in
which a cancel is refused. -/
def cutoff : Int := 500

/-- The vote validator's own hash (`own_hash`): the vote input's payment
credential, the vote NFT's policy, and `DaoSettings.vote_validator`. -/
def votePolicy : ByteString := "vote_policy_28_bytes_long!!!"

/-- The proposal validator's hash (`DaoSettings.proposal_validator`): the policy
of the proposal NFT the proposal input is located by. -/
def proposalPolicy : ByteString := "proposal_policy_28_bytes_lng"

/-- The DAO settings' `stake_validator` field (never read on this path). -/
def stakeValidator : ByteString := "stake_validator_28_bytes_lng"

/-- The vote datum's `stake_owner` hash (`VerificationKey` credential). -/
def owner : ByteString := "vote_owner_vk_hash_28_bytes!!"

/-- The vote NFT's asset name. -/
def voteToken : ByteString := "VOTE"

/-- The vote datum's `proposal` token name, and the proposal NFT's name. -/
def proposalName : ByteString := "PROP"

/-- The transaction id shared by the fixture's inputs. -/
def txId : ByteString := "tx_id_placeholder_32_bytes!!!!!!"

/-- The proposal's `start_time` (POSIX ms). -/
def startTime : Int := 1000

/-- The proposal's `timing_config.draft_length` (ms). -/
def draftLength : Int := 1000

/-- The proposal's `timing_config.voting_length` (ms). -/
def votingLength : Int := 2000

/-- `voting_end = start_time + draft_length + voting_length` = 4000. -/
def votingEnd : Int := startTime + draftLength + votingLength

/-- `voting_end - cancel_cutoff` = 3500: the last instant a cancel is allowed. -/
def boundary : Int := votingEnd - cutoff

/-- The fixture's fixed lower bound (ms); never read by the guard. -/
def lowerBound : Int := 3400

/-! ## The context's pieces -/

/-- A `Script` credential: `Constr 1 [B hash]`. -/
def scriptCredential (h : ByteString) : Credential := .ScriptCredential h

/-- A `VerificationKey` credential: `Constr 0 [B hash]`. -/
def vkCredential (h : ByteString) : Credential := .PubKeyCredential h

/-- An address with the given payment credential and no stake credential. -/
def addr (c : Credential) : Address :=
  { addressCredential := c, addressStakingCredential := none }

/-- `qty` ada as a `Value` entry. The ada policy id is `""`, which sorts first in
canonical ascending-byte key order. -/
def ada (qty : Int) : Data × Data := (Data.B "", Data.Map [(Data.B "", Data.I qty)])

/-- One native asset `(policy, name) ↦ qty` as a `Value` entry. -/
def asset (policy name : ByteString) (qty : Int) : Data × Data :=
  (Data.B policy, Data.Map [(Data.B name, Data.I qty)])

/-- `ProposalThresholds { create, cosign, accept, vote, execute }` as `Data`. -/
def thresholdsData : Data :=
  Data.Constr 0 [Data.I 100, Data.I 50, Data.I 100, Data.I 10, Data.I 200]

/-- `ProposalTimingConfig { draft_length, voting_length, tally_length }` as
`Data`. -/
def timingsData : Data :=
  Data.Constr 0 [Data.I draftLength, Data.I votingLength, Data.I 3000]

/-- `ProposalDatum { thresholds, timing_config, start_time, status, results }`
as `Data`, with `status = Voting` (`Constr 1 []`) and no recorded results. -/
def proposalDatumData : Data :=
  Data.Constr 0
    [thresholdsData, timingsData, Data.I startTime, Data.Constr 1 [], Data.List []]

/-- `DaoSettings { thresholds, timings, stake_validator, proposal_validator,
vote_validator }` as `Data` - the DAO's own settings type, which is what the
settings contract's opaque `current` decodes to. -/
def daoSettingsData : Data :=
  Data.Constr 0
    [ thresholdsData, timingsData, Data.B stakeValidator
    , Data.B proposalPolicy, Data.B votePolicy ]

/-- `SettingsDatum { current, next, next_apply }` as `Data`, with the pending
slots `None` (`Constr 1 []`). -/
def settingsDatumData : Data :=
  Data.Constr 0 [daoSettingsData, Data.Constr 1 [], Data.Constr 1 []]

/-- `VoteDatum { stake_owner, proposal, voted_option, stake }` as `Data`. -/
def voteDatumData : Data :=
  Data.Constr 0
    [IsData.toData (vkCredential owner), Data.B proposalName, Data.I 0, Data.I 10]

/-- The vote input's value: the vote NFT (exactly 1) plus ada. -/
def voteValue : Value := [ada 2_000_000, asset votePolicy voteToken 1]

/-- The proposal input's value: the proposal NFT (exactly 1) plus ada.
`has_nft_strict` tolerates ada and rejects every other asset. -/
def proposalValue : Value := [ada 2_000_000, asset proposalPolicy proposalName 1]

/-- The settings reference input's value: the settings NFT (exactly 1) plus ada. -/
def settingsValue : Value := [ada 2_000_000, asset settingsPolicy settingsName 1]

/-- The transaction's mint: the vote NFT at `-1` under `own_hash`. -/
def mintValue : Value := [asset votePolicy voteToken (-1)]

/-- The vote's own output reference (index 0). -/
def voteOutRef : TxOutRef := { txOutRefId := txId, txOutRefIdx := 0 }

/-- The proposal's output reference (index 1). -/
def proposalOutRef : TxOutRef := { txOutRefId := txId, txOutRefIdx := 1 }

/-- The settings reference input's output reference (index 2). -/
def settingsOutRef : TxOutRef := { txOutRefId := txId, txOutRefIdx := 2 }

/-- A `TxOut` with an inline datum and no reference script. -/
def mkTxOut (a : Address) (v : Value) (d : Data) : TxOut :=
  { txOutAddress := a
    txOutValue := v
    txOutDatum := .OutputDatum d
    txOutReferenceScript := none }

/-- A `TxInInfo` resolving a `TxOut` at the given reference. -/
def mkTxIn (r : TxOutRef) (a : Address) (v : Value) (d : Data) : TxInInfo :=
  { txInInfoOutRef := r, txInInfoResolved := mkTxOut a v d }

/-- `VoteRedeemer.Cancel` = `Constr 1 []` (`TallyVote { out_idx }` is
`Constr 0 [I out_idx]`). -/
def cancelRedeemer : Redeemer := Data.Constr 1 []

/-- The transaction's `TxInfo`: the vote input, the proposal and settings
reference inputs, the NFT burn, `owner` among the signatories, and a finite
`[3400, upper]` validity range. Everything else is empty. -/
def baseTxInfo (upper : Int) : TxInfo :=
  { txInfoInputs :=
      [ mkTxIn voteOutRef (addr (scriptCredential votePolicy)) voteValue voteDatumData ]
    txInfoReferenceInputs :=
      [ mkTxIn settingsOutRef (addr (scriptCredential settingsPolicy)) settingsValue
          settingsDatumData
      , mkTxIn proposalOutRef (addr (scriptCredential proposalPolicy)) proposalValue
          proposalDatumData ]
    txInfoOutputs := []
    txInfoFee := 0
    txInfoMint := mintValue
    txInfoTxCerts := []
    txInfoWdrl := []
    txInfoValidRange := IsData.toData (CardanoLedgerApi.V1.Time.between lowerBound upper)
    txInfoSignatories := [owner]
    txInfoRedeemers := []
    txInfoData := []
    txInfoId := txId
    txInfoVotes := []
    txInfoProposalProcedures := []
    txInfoCurrentTreasuryAmount := IsData.toData (none : Option Int)
    txInfoTreasuryDonation := IsData.toData (none : Option Int) }

/-- A `Cancel` context: the transaction spends the vote UTxO (at `own_ref` =
`voteOutRef`), **references** the proposal and settings UTxOs, burns the vote
NFT, carries `owner`'s signature, and its validity range's **upper** bound is
`upper`. The handler's own datum is the vote datum, read out of the
`SpendingScript` info. -/
def mkCtx (upper : Int) : ScriptContext :=
  { scriptContextTxInfo := baseTxInfo upper
    scriptContextRedeemer := cancelRedeemer
    scriptContextScriptInfo := .SpendingScript voteOutRef (some voteDatumData) }

/-- Run the compiled `spend` handler on `ctx`, applying the validator's five
parameters as `Data`: `staked_token_policy`, `staked_token_name`,
`settings_policy`, `settings_token_name`, `cancel_cutoff`, then the
`ScriptContext`. -/
def runWith (cut : Int) (ctx : ScriptContext) :=
  cekExecuteProgram voteSpendValidator
    [ toTerm (Data.B stakedPolicy)
    , toTerm (Data.B stakedName)
    , toTerm (Data.B settingsPolicy)
    , toTerm (Data.B settingsName)
    , toTerm (Data.I cut)
    , toTerm ctx ] 5000000

/-- The handler run with the validator's nominal parameters. -/
def run (ctx : ScriptContext) := runWith cutoff ctx

/-- The compiled validator **accepts** `ctx` (halts with unit). -/
def accepts (ctx : ScriptContext) : Prop := run ctx = .Halt (.VCon Const.Unit)

/-- The compiled validator **rejects** `ctx`. -/
def rejects (ctx : ScriptContext) : Prop := ¬ accepts ctx

/-! ## The contexts under test -/

/-- A cancel whose validity interval ends at `3499 < voting_end - cancel_cutoff =
3500`: strictly before the cutoff window. -/
def beforeCutoffCtx : ScriptContext := mkCtx 3499

/-- The same cancel with `upper = 3600`, inside the final `cancel_cutoff` window
`[3500, 4000)`. -/
def insideCutoffCtx : ScriptContext := mkCtx 3600

/-- The same cancel with `upper = 3500 = voting_end - cancel_cutoff`: exactly at
the boundary, which the strict `<` still refuses. -/
def atTheBoundaryCtx : ScriptContext := mkCtx 3500

/-! ## Theorems -/

/-- **Completeness.** A cancel whose validity interval ends strictly before
`voting_end - cancel_cutoff` is accepted: the whole context is otherwise
well-formed (settings reference input, proposal input, NFT burn, signatory) and
the whole pipeline runs to a unit halt. -/
theorem before_cutoff_accepts : accepts beforeCutoffCtx := by
  blaster

/-- **Robustness.** A cancel whose validity interval reaches inside the final
`cancel_cutoff` window is rejected. -/
theorem inside_cutoff_rejects : rejects insideCutoffCtx := by
  blaster

/-- **Robustness.** A cancel whose upper bound is exactly `voting_end -
cancel_cutoff` is rejected: the guard is the strict `upper < voting_end -
cancel_cutoff`. -/
theorem at_the_boundary_rejects : rejects atTheBoundaryCtx := by
  blaster

end Formal.Treasury.VoteCancel.Cutoff
