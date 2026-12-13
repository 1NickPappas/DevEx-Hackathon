/-
Treasury stake-delegation effect - the DAO-authorised delegation, proved on the
compiled `withdraw` handler.

Properties about the compiled handler of
`on-chain/validators/treasury_stake_delegation.ak`, the withdraw-0 effect a
delegation poll lists as its executable option. The validator is a
*parameterized* validator with a single parameter (`proposal_policy`, the
proposal validator's own hash), so the compiled program has two top-level
lambdas -

    \proposal_policy -> \ctx

- and the parameter is applied as `Data`. The handler's own redeemer and account
are read out of `ctx` (`scriptContextRedeemer`, `scriptContextScriptInfo`), not
passed as CEK arguments. Note the arity: one parameter plus the context, where
`Formal/Treasury/Stake/Datum.lean` applies four parameters plus the context.

## The predicate: `authorizes` -> `treasury/stake.authorized_target`

The withdraw body is

    expect Script(own_hash) = account
    authorizes(proposal_policy, own_hash, self)

and `authorizes` (`on-chain/lib/treasury/stake_delegation.ak`) is exactly
`when authorized_target(proposal_policy, own_hash, self) is { Some(_) -> True,
None -> False }`. `authorized_target` (`on-chain/lib/treasury/stake.ak`) is the
conjunction of three reads:

  * **`am_i_the_winner(proposal_policy, own_hash, self)`** - the library's poll
    closure check (`contracts_library/dao/proposal/effect.ak`): exactly **one**
    input whose value carries a quantity-**1** token under `proposal_policy`
    (`has_any_nft`) *and* whose payment credential is `Script(proposal_policy)`,
    consumed with `EndProposal { winner: Some(w) }` where `w == own_hash`. Zero
    or two polls, a different winner, or a non-`EndProposal` redeemer all return
    `False`; the poll's tally, execute threshold and deadline are enforced by the
    proposal validator `proposal_policy` names, so they are not re-read here.
  * **the effect's own withdraw-0 is present**: `has_key(self.withdrawals,
    Script(own_hash))`. Being named the winner is not enough - the effect must
    actually run, so a closure that lists this script without invoking it cannot
    authorise anything.
  * **the poll's committed pool**: `proposal_pool` re-finds that single proposal
    input, `expect`s its inline datum to decode as a `ProposalDatum`, and
    requires `results` to be exactly `[own_hash, pool]` with `results[0] ==
    own_hash`. `results` is the one immutable free field the library's
    `ProposalDatum` offers, and it is where the community committed the pool.

The certificate itself is **not** checked here: this script must be deployable
before the stake credential (which names it), so the certificate check lives in
the stake credential's `publish` handler. This module proves only the poll half;
`Formal/Treasury/Stake/Datum.lean` proves the certificate half, built from the
same poll.

## Fixture

The concrete contexts mirror `on-chain/lib/treasury/stake_delegation.test.ak`.
Every association map lists its keys in the ledger's canonical ascending-byte
order: Aiken's `dict.get_or_else` early-exits once the key under the cursor is
`>=` the searched key, so an out-of-order map silently resolves lookups to the
default and the theorems become vacuous. `Value` is a Plutus association map
(`Data.Map`), not a list of pairs; `txInfoRedeemers` is a `Data.Map` keyed by
`ScriptPurpose`, so a `Spending` entry is `Constr 1 [Constr 0 [B txid, I index]]`.

> [!IMPORTANT]
> The prelude's `Option` wire encoding is `None = Constr 1 []`,
> `Some(x) = Constr 0 [x]` (NOT `None = 0`), the same order as the
> `CardanoLedgerApi` `IsData (Option a)` instance used here. The poll's
> `ProposalRedeemer.EndProposal { winner: Some(h) }` is therefore
> `Constr 5 [Constr 0 [B h]]` (`Cosign`, `AcceptDraft`, `RejectDraft`,
> `EndVotingStage`, `TallyVotes`, `EndProposal` are declared in that order, so
> the tags are 0-5), and `ProposalStatus.Voting` is `Constr 1 []`.

- Completeness: a poll that closed with `EndProposal { winner: Some(this
  script) }`, carries `results = [this script, pool]` and presents this script's
  own withdraw-0 is accepted.
- Robustness:   the same transaction naming another winner, or no winner, or
  omitting the effect's withdrawal, or whose poll carries another option first
  or a longer `results` list, or with no poll at all, is rejected; and the
  accepted transaction invoked under the spend or mint purpose is rejected by
  the wrapper (`else(_) { fail }`).

All statements are about these *concrete* contexts, not a universally quantified
rule; Blaster discharges them by symbolically executing the CEK machine on the
compiled bytecode. Each rejection twin is built from the accepted one, differing
in exactly the one field under test.
-/
import Blaster
import PlutusCore.UPLC
import CardanoLedgerApi.V3
import Formal.Common
import Formal.Treasury.StakeDelegation.Script

namespace Formal.Treasury.StakeDelegation.Datum

open PlutusCore.UPLC.Term (Program Const)
open PlutusCore.ByteString (ByteString)
open PlutusCore.Data (Data)
open CardanoLedgerApi.IsData.Class (IsData toTerm)
open CardanoLedgerApi.V3
  (Address Credential OutputDatum Redeemer ScriptContext ScriptInfo ScriptPurpose
   TxId TxInInfo TxOut TxOutRef TxInfo Value Withdrawals)
open Formal.Treasury.StakeDelegation.Script (withdrawValidator)
open PlutusCore.UPLC.CekMachine (cekExecuteProgram)

/-! ## The validator's parameter and the fixture's constants -/

/-- The `proposal_policy` parameter: the proposal validator's own hash, pinned at
compile time so transaction data cannot forge an approving poll (28 bytes). -/
def proposalPolicy : ByteString := "proposal_policy_28_bytes!!!!"

/-- This script's own hash: the withdraw-0 credential it runs under, the winner
the closure must name, and `results[0]` of the poll it reads (28 bytes). -/
def effectHash : ByteString := "delegation_effect_28_bytes!!"

/-- Another 28-byte script hash: a losing candidate the closure could name
instead, and a stand-in for a poll's first option that is not this effect. -/
def otherEffect : ByteString := "other_effect_28_bytes_long!!!"

/-- The pool the poll commits: `results = [effectHash, poolA]` (28 bytes). -/
def poolA : ByteString := "pool_a_28_bytes_long!!!!!!!!"

/-- The proposal NFT's asset name: the poll's one-shot token. -/
def proposalName : ByteString := "PROP"

/-- The pending transaction's id (`txInfoId`; never read on this path). -/
def txId : ByteString := "tx_id_placeholder_32_bytes!!!!!!"

/-! ## The context's pieces -/

/-- A `Script` credential: `Constr 1 [B hash]`. -/
def scriptCredential (h : ByteString) : Credential := .ScriptCredential h

/-- An address with the given payment credential and no stake credential. -/
def address (c : Credential) : Address :=
  { addressCredential := c, addressStakingCredential := none }

/-- `from_script(h)`: the script address Aiken's `is_proposal` demands. -/
def scriptAddress (h : ByteString) : Address := address (scriptCredential h)

/-- The output reference of the UTxO at input index `index`. -/
def ref (index : Int) : TxOutRef := { txOutRefId := txId, txOutRefIdx := index }

/-- `qty` ada as a `Value` entry. The ada policy id is `""`, which sorts first in
canonical ascending-byte order. -/
def ada (qty : Int) : Data × Data := (Data.B "", Data.Map [(Data.B "", Data.I qty)])

/-! ## The poll -/

/-- `ProposalThresholds { create, cosign, accept, vote, execute }` as `Data`. -/
def proposalThresholdsData : Data :=
  Data.Constr 0 [Data.I 1, Data.I 1, Data.I 1, Data.I 1, Data.I 1]

/-- `ProposalTimingConfig { draft_length, voting_length, tally_length }` as
`Data`. -/
def proposalTimingData : Data := Data.Constr 0 [Data.I 1, Data.I 1, Data.I 1]

/-- `ProposalDatum { thresholds, timing_config, start_time, status, results }` as
`Data`, with `status = Voting` (`Constr 1 []`) and the immutable commitment
`results` given. `proposal_pool` reads only `results`. -/
def proposalDatum (results : List ByteString) : Data :=
  Data.Constr 0
    [ proposalThresholdsData
    , proposalTimingData
    , Data.I 0
    , Data.Constr 1 []
    , Data.List (results.map Data.B) ]

/-- The poll's bringing-up token: exactly one quantity-`1` token under
`proposal_policy` - what `has_any_nft` looks for. -/
def proposalNftToken : Data × Data :=
  (Data.B proposalPolicy, Data.Map [(Data.B proposalName, Data.I 1)])

/-- The single poll input: at the proposal validator's own script address, with
the NFT-bearing value and an inline `ProposalDatum` committing `results`. -/
def proposalInput (results : List ByteString) : TxInInfo :=
  { txInInfoOutRef := ref 0
    txInInfoResolved :=
      { txOutAddress := scriptAddress proposalPolicy
        txOutValue := [ada 2_000_000, proposalNftToken]
        txOutDatum := .OutputDatum (proposalDatum results)
        txOutReferenceScript := none } }

/-! ## Redeemers -/

/-- `ProposalRedeemer.EndProposal { winner: Some(h) }` = `Constr 5 [Constr 0 [B h]]`. -/
def endProposalRedeemer (winner : ByteString) : Redeemer :=
  Data.Constr 5 [Data.Constr 0 [Data.B winner]]

/-- `ProposalRedeemer.EndProposal { winner: None }` = `Constr 5 [Constr 1 []]`: a
poll that closed without executing anything. -/
def noWinnerRedeemer : Redeemer := Data.Constr 5 [Data.Constr 1 []]

/-- The withdraw-0's own redeemer: `()`. The handler's `_redeemer` is `Data` and
never read. -/
def unitRedeemer : Redeemer := Data.Constr 0 []

/-- A `Spend` redeemer map entry: the purpose key the ledger emits for a spent
input, paired with the poll's closure redeemer (`spend_redeemer` looks up exactly
this key). -/
def spendRedeemer (r : TxOutRef) (redeemer : Redeemer) : ScriptPurpose × Redeemer :=
  (ScriptPurpose.Spending r, redeemer)

/-! ## The transaction under test -/

/-- Aiken's `interval.everything`: lower bound `-inf` inclusive, upper `+inf`
inclusive (`IntervalBoundType` is
`NegativeInfinity | Finite | PositiveInfinity`). Never read by this effect. -/
def everythingRange : Data :=
  Data.Constr 0
    [ Data.Constr 0 [Data.Constr 0 [], Data.Constr 1 []]
    , Data.Constr 0 [Data.Constr 2 [], Data.Constr 1 []] ]

/-- The delegation transaction's `TxInfo`: the single poll spent and closed with
`EndProposal { winner }`, and this effect's own withdraw-0. Everything else is
empty (`TxInfo`'s option-valued fields are the prelude's `None`,
`Constr 1 []`). -/
def effectTxInfo (results : List ByteString) (winner : ByteString)
    (withEffectWithdrawal : Bool) : TxInfo :=
  { txInfoInputs := [proposalInput results]
    txInfoReferenceInputs := []
    txInfoOutputs := []
    txInfoFee := 0
    txInfoMint := []
    txInfoTxCerts := []
    txInfoWdrl := if withEffectWithdrawal then [(scriptCredential effectHash, 0)] else []
    txInfoValidRange := everythingRange
    txInfoSignatories := []
    txInfoRedeemers := [spendRedeemer (ref 0) (endProposalRedeemer winner)]
    txInfoData := []
    txInfoId := txId
    txInfoVotes := []
    txInfoProposalProcedures := []
    txInfoCurrentTreasuryAmount := Data.Constr 1 []
    txInfoTreasuryDonation := Data.Constr 1 [] }

/-- A context whose script info is the withdraw-0's own reward credential: the
only purpose this script answers. -/
def rewardingCtx (txInfo : TxInfo) : ScriptContext :=
  { scriptContextTxInfo := txInfo
    scriptContextRedeemer := unitRedeemer
    scriptContextScriptInfo := .RewardingScript (scriptCredential effectHash) }

/-! ## The contexts under test -/

/-- The voted delegation: one poll closed with `EndProposal { winner: Some(this
script) }`, `results = [this script, poolA]`, and this effect's withdraw-0
present. -/
def votedDelegationCtx : ScriptContext :=
  rewardingCtx (effectTxInfo [effectHash, poolA] effectHash true)

/-- The accepted transaction naming a *different* winner instead: the poll closed
with another effect. Differs from `votedDelegationCtx` in exactly the winner. -/
def anotherWinnerCtx : ScriptContext :=
  rewardingCtx (effectTxInfo [effectHash, poolA] otherEffect true)

/-- The accepted transaction whose poll closed with no winner at all. -/
def noWinnerCtx : ScriptContext :=
  rewardingCtx
    { effectTxInfo [effectHash, poolA] effectHash true with
      txInfoRedeemers := [spendRedeemer (ref 0) noWinnerRedeemer] }

/-- The accepted transaction without this effect's withdraw-0: being named the
winner is not enough, the effect must actually run. -/
def withoutEffectWithdrawalCtx : ScriptContext :=
  rewardingCtx (effectTxInfo [effectHash, poolA] effectHash false)

/-- The accepted transaction whose poll puts another option first:
`results = [otherEffect, poolA]`. `am_i_the_winner` only reads the closure
declaration, so this is the poll's own commitment half - `results[0]` must be
this effect. -/
def firstOptionNotTheEffectCtx : ScriptContext :=
  rewardingCtx (effectTxInfo [otherEffect, poolA] effectHash true)

/-- The accepted transaction whose poll commits a longer `results` list: the
commitment must be exactly the `[effect, pool]` pair. -/
def extraResultOptionCtx : ScriptContext :=
  rewardingCtx (effectTxInfo [effectHash, poolA, otherEffect] effectHash true)

/-- The accepted transaction with no poll at all. -/
def noPollCtx : ScriptContext :=
  rewardingCtx
    { effectTxInfo [effectHash, poolA] effectHash true with
      txInfoInputs := []
      txInfoRedeemers := [] }

/-- The accepted transaction invoked under the **spend** purpose instead. The
wrapper's `else(_) { fail }` refuses it. -/
def spendPurposeCtx : ScriptContext :=
  { votedDelegationCtx with
    scriptContextScriptInfo := .SpendingScript (ref 0) (some (proposalDatum [effectHash, poolA])) }

/-- The accepted transaction invoked under the **mint** purpose instead. -/
def mintPurposeCtx : ScriptContext :=
  { votedDelegationCtx with scriptContextScriptInfo := .MintingScript proposalPolicy }

/-! ## Running the compiled handler -/

/-- Run the compiled handler on `ctx`, applying the validator's single parameter
as `Data` (`proposal_policy`), then the `ScriptContext`. -/
def runWith (policy : ByteString) (ctx : ScriptContext) :=
  cekExecuteProgram withdrawValidator [toTerm policy, toTerm ctx] 5000000

/-- The handler run with the validator's nominal parameter. -/
def run (ctx : ScriptContext) := runWith proposalPolicy ctx

/-- The compiled validator **accepts** `ctx` (halts with unit). -/
def accepts (ctx : ScriptContext) : Prop := run ctx = .Halt (.VCon Const.Unit)

/-- The compiled validator **rejects** `ctx`. -/
def rejects (ctx : ScriptContext) : Prop := ¬ accepts ctx

/-! ## Theorems -/

/-- **Completeness.** A poll closed with `EndProposal { winner: Some(this
script) }`, committing `results = [this script, poolA]`, with this effect's own
withdraw-0 present, is accepted: the DAO voted for this effect and the effect
runs. -/
theorem voted_delegation_accepts : accepts votedDelegationCtx := by
  blaster

/-- **Robustness.** The same transaction naming a different winner is rejected:
the approval is bound to this script's own hash, not merely to "a poll closed",
so a bounds change or any other winner cannot carry a delegation. -/
theorem another_winner_rejected : rejects anotherWinnerCtx := by
  blaster

/-- **Robustness.** The same transaction whose poll closed with no winner is
rejected. -/
theorem no_winner_rejected : rejects noWinnerCtx := by
  blaster

/-- **Robustness.** The same transaction without this effect's withdraw-0 is
rejected: the winner's effect must actually run, so a closure cannot point at
this script while authorising something else. -/
theorem without_the_effect_withdrawal_rejected : rejects withoutEffectWithdrawalCtx := by
  blaster

/-- **Robustness.** The same transaction whose poll commits another option first
(`results[0] != this script`) is rejected: `am_i_the_winner` reads only the
closure, so pinning `results[0]` is this effect's own half of the check. -/
theorem poll_first_option_not_the_effect_rejected : rejects firstOptionNotTheEffectCtx := by
  blaster

/-- **Robustness.** The same transaction whose poll commits more than the
`[effect, pool]` pair is rejected: the commitment is matched exactly. -/
theorem extra_result_option_rejected : rejects extraResultOptionCtx := by
  blaster

/-- **Robustness.** A bare withdrawal far from any poll is rejected: until the
ledger dispatches this script for a poll's closure there is nothing to authorise
against, so no closure means no delegation. -/
theorem no_poll_rejected : rejects noPollCtx := by
  blaster

/-- **Robustness (the wrapper).** The accepted transaction invoked under the
**spend** purpose is rejected: the script answers only `RewardingScript`, so the
spend purpose takes `else(_) { fail }`. The context differs from
`voted_delegation_accepts` in exactly `scriptContextScriptInfo`. -/
theorem spend_purpose_rejected : rejects spendPurposeCtx := by
  blaster

/-- **Robustness (the wrapper).** The accepted transaction invoked under the
**mint** purpose is rejected by the same dispatch. -/
theorem mint_purpose_rejected : rejects mintPurposeCtx := by
  blaster

end Formal.Treasury.StakeDelegation.Datum
