/-
Treasury admin - the wallet's `admin` credential, proved on the compiled
`withdraw` handler.

Properties about the compiled handler of `on-chain/validators/treasury_admin.ak`,
the withdraw-0 script the wallet's `admin` credential names (`smart_wallet.admin`
is a `Credential`, and a `Script` credential is satisfied by the mere *presence*
of a withdraw-0). The validator is a *parameterized* validator with a single
parameter (`proposal_policy`), so the compiled program has two top-level lambdas

    \proposal_policy -> \ctx

- and the parameter is applied as `Data`. Its redeemer, account and transaction
are read out of `ctx` (`scriptContextRedeemer`, `scriptContextScriptInfo`), not
passed as CEK arguments. Note the arity: one parameter plus the context, where
`Formal/Treasury/Registry/Datum.lean` applies five parameters plus the context
and `Formal/Treasury/Settings/Datum.lean` four.

## The wrapper layer, which `aiken check` never reaches

`aiken build -u` dumps the *whole* compiled multivalidator once per purpose it
declares, and for this validator `artifacts/treasury_admin.treasury_admin.withdraw.uplc`
and `...else.uplc` are byte-identical (`plutus.json` gives both the hash
`22055563…`). So the flat under test is the wrapper: the purpose dispatch plus
the `else(_) { fail }` arm, neither of which the Aiken tests can observe - they
call `am_i_the_winner` directly. A context whose `scriptContextScriptInfo` is
not `RewardingScript` takes the `else` arm and fails whatever the transaction
looks like, which is why the accepted context below is run under
`RewardingScript (Script admin_hash)`. `spend_purpose_rejected` and
`mint_purpose_rejected` pin that dispatch down: they reuse the accepted closure
transaction unchanged and move only the script info, so a rejection there can
only come from the wrapper.

## The predicate: `am_i_the_winner`, which this script delegates to

The withdraw body is

    expect Script(own_hash) = account
    am_i_the_winner(proposal_policy, own_hash, self)

(`on-chain/validators/treasury_admin.ak`), and `am_i_the_winner`
(`contracts_library/dao/proposal/effect.ak`) is

  * **exactly one poll**, where a poll is an input whose value carries any
    quantity-**1** token under `proposal_policy` (`has_any_nft`) *and* whose
    payment credential is `Script(proposal_policy)`. Zero polls, or two
    simultaneous ones, return `False` - a single approval must not be ambiguous
    between two closures.
  * **consumed with `EndProposal`.** the `Spend` redeemer recorded for *that
    input's own reference* is cast with `expect end: ProposalRedeemer = ...`,
    then matched. Only `EndProposal { winner: Some(w) }` with `w == own_hash`
    returns `True`; every other `ProposalRedeemer` arm - including
    `EndProposal { winner: None }`, a closure that executed nothing - returns
    `False`. A `TallyVotes` redeemer is still a *valid* `ProposalRedeemer`, so
    it reaches the single-arm `when` and returns `False` rather than failing the
    cast (`non_end_proposal_redeemer_rejected` is that distinction).
  * the declaration itself is already verified against the tally, the execute
    threshold and the tally deadline by the **proposal validator** the pinned
    `proposal_policy` names; this script only closes the loop on the winner.
    That is why the fixture's validity range (`interval.after(tally_end)`) and
    its datum are never read here.

`proposal_policy` is pinned at compile time on purpose: deriving it from
transaction data would let anyone forge an approving poll, so the parameter is
applied once in `runWith` and every theorem below runs against it.

## Fixture

The concrete contexts mirror `on-chain/lib/treasury/admin.test.ak`. Every
association map lists its keys in the ledger's canonical order: Aiken's
`dict.get_or_else` early-exits once the key under the cursor is `>=` the
searched key, so an out-of-order map silently resolves lookups to the default
and the theorems become vacuous. `Value` and `Pairs` are Plutus association maps
(`Data.Map`), not lists of pairs; `txInfoRedeemers` is a `Data.Map` keyed by
`ScriptPurpose`, so a `Spending` entry is `Constr 1 [Constr 0 [B txid, I index]]`.

> [!IMPORTANT]
> The prelude's `Option` wire encoding is `None = Constr 1 []`,
> `Some(x) = Constr 0 [x]` (NOT `None = 0`), the same order as the
> `CardanoLedgerApi` `IsData (Option a)` instance used here. The poll's
> `ProposalRedeemer.EndProposal { winner: Some(h) }` is therefore
> `Constr 5 [Constr 0 [B h]]` (`Cosign`, `AcceptDraft`, `RejectDraft`,
> `EndVotingStage`, `TallyVotes`, `EndProposal` are declared in that order, so
> the tags are 0-5).

- Completeness: a closure that spends exactly one poll and consumes it with
  `EndProposal { winner: Some(admin_hash) }` is accepted, run as the withdraw-0
  at `Script(admin_hash)`.
- Robustness:   the same closure naming a *different* winner, or no winner at
  all, is rejected; the closure with two polls closed at once is rejected; a
  UTxO shaped like a poll but sitting behind another script's address, or
  carrying no token under `proposal_policy`, or a fungible token of it, is not a
  poll at all and the closure has none, so it is rejected; a bare withdrawal far
  from any poll is rejected; a poll consumed with a non-`EndProposal` redeemer,
  or with no redeemer recorded for its reference, is rejected; and the accepted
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
import Formal.Treasury.Admin.Script

namespace Formal.Treasury.Admin.Datum

open PlutusCore.UPLC.Term (Program Const)
open PlutusCore.ByteString (ByteString)
open PlutusCore.Data (Data)
open CardanoLedgerApi.IsData.Class (IsData toTerm)
open CardanoLedgerApi.V3
  (Address Credential OutputDatum Redeemer ScriptContext ScriptInfo ScriptPurpose
   TxId TxInInfo TxOut TxOutRef TxInfo Value Withdrawals)
open Formal.Treasury.Admin.Script (withdrawValidator)
open PlutusCore.UPLC.CekMachine (cekExecuteProgram)

/-! ## The validator's parameter and the fixture's constants -/

/-- The `proposal_policy` parameter: the proposal validator's own hash, pinned at
compile time so transaction data cannot forge an approving poll (28 bytes). -/
def proposalPolicy : ByteString := "proposal_policy_28_bytes!!"

/-- This script's own hash: the wallet's `admin` credential, the reward
credential the withdraw-0 runs under, and the value a winning `EndProposal` must
name (28 bytes). -/
def adminHash : ByteString := "treasury_admin_hash_28_bytes"

/-- Another 28-byte script hash: a *losing* candidate effect the closure could
name instead. -/
def otherHash : ByteString := "other_effect_hash_28_bytes!"

/-- The proposal NFT's asset name: the poll's one-shot token. -/
def proposalName : ByteString := "PROP"

/-- The pending transaction's id (`txInfoId`; never read on this path). -/
def txId : ByteString := "tx_id_placeholder_32_bytes!!!!!!"

/-- The poll's tally deadline (milliseconds). Never read by this authorizer - the
proposal validator is what enforces the tally window. -/
def tallyEnd : Int := 6_500

/-! ## The context's pieces -/

/-- A `Script` credential: `Constr 1 [B hash]`. -/
def scriptCredential (h : ByteString) : Credential := .ScriptCredential h

/-- An address with the given payment credential and no stake credential. -/
def address (c : Credential) : Address :=
  { addressCredential := c, addressStakingCredential := none }

/-- `from_script(h)`: the script address Aiken's `is_proposal` demands. -/
def scriptAddress (h : ByteString) : Address := address (scriptCredential h)

/-- The output reference of the poll at input index `index`. -/
def propRef (index : Int) : TxOutRef := { txOutRefId := txId, txOutRefIdx := index }

/-- `qty` ada as a `Value` entry. The ada policy id is `""`, which sorts first in
canonical ascending-byte order. -/
def ada (qty : Int) : Data × Data := (Data.B "", Data.Map [(Data.B "", Data.I qty)])

/-! ## Redeemers -/

/-- `ProposalRedeemer.TallyVotes` = `Constr 4 []`: a *valid* `ProposalRedeemer`,
so the cast in `am_i_the_winner` succeeds and the single-arm `when` returns
`False` rather than failing the transaction. Declaring it pins that distinction. -/
def tallyVotesRedeemer : Redeemer := Data.Constr 4 []

/-- `ProposalRedeemer.EndProposal { winner: Some(h) }` = `Constr 5 [Constr 0 [B h]]`. -/
def endProposalRedeemer (winner : ByteString) : Redeemer :=
  Data.Constr 5 [Data.Constr 0 [Data.B winner]]

/-- `ProposalRedeemer.EndProposal { winner: None }` = `Constr 5 [Constr 1 []]`: a
closure that executed nothing. -/
def noWinnerRedeemer : Redeemer := Data.Constr 5 [Data.Constr 1 []]

/-- The withdraw-0's own redeemer: `()`. The handler's `_redeemer` is `Data` and
never read. -/
def unitRedeemer : Redeemer := Data.Constr 0 []

/-! ## The poll datum (never read by this authorizer) -/

/-- `ProposalThresholds { create, cosign, accept, vote, execute }` as `Data`. -/
def proposalThresholdsData : Data :=
  Data.Constr 0 [Data.I 100, Data.I 50, Data.I 100, Data.I 10, Data.I 200]

/-- `ProposalTimingConfig { draft_length, voting_length, tally_length }` as `Data`. -/
def proposalTimingData : Data :=
  Data.Constr 0 [Data.I 1_000, Data.I 2_000, Data.I 3_000]

/-- The closing poll's `ProposalDatum { thresholds, timing_config, start_time,
status, results }` as `Data`, with `status = Tally { votes: [0, 250] }` and both
candidate hashes listed. `am_i_the_winner` reads only the redeemer, so this
never influences a theorem - it keeps the fixture shaped like a real poll. -/
def tallyDatum : Data :=
  Data.Constr 0
    [ proposalThresholdsData
    , proposalTimingData
    , Data.I 500
    , Data.Constr 2 [Data.List [Data.I 0, Data.I 250]]
    , Data.List [Data.B otherHash, Data.B adminHash] ]

/-! ## Values -/

/-- A value carrying the proposal NFT: exactly one quantity-`1` token under
`proposal_policy` - what `has_any_nft` looks for. -/
def proposalNftValue : Value :=
  [(Data.B proposalPolicy, Data.Map [(Data.B proposalName, Data.I 1)])]

/-- The same token with quantity `2`: a fungible asset of the proposal policy is
not an NFT, so `has_any_nft` refuses it. -/
def proposalFungibleValue : Value :=
  [(Data.B proposalPolicy, Data.Map [(Data.B proposalName, Data.I 2)])]

/-- A value that holds no token under `proposal_policy` at all. -/
def adaOnlyValue : Value := [ada 5_000_000]

/-- The closure burns the poll's one-shot token: `-1` under `proposal_policy`.
Never read by this authorizer. -/
def burnedValue : Value :=
  [(Data.B proposalPolicy, Data.Map [(Data.B proposalName, Data.I (-1))])]

/-- The withdrawal that runs this script: a withdraw-0 at the script's own
reward credential, exactly the wallet `admin` credential set to
`Script(admin_hash)`. Never read by `am_i_the_winner`. -/
def withdrawal : Withdrawals := [(scriptCredential adminHash, 0)]

/-- Aiken's `interval.after(tallyEnd)`: lower bound `Finite(tallyEnd)` inclusive,
upper bound `+inf` inclusive (`IntervalBoundType` is
`NegativeInfinity | Finite | PositiveInfinity`). Never read on this path. -/
def afterTallyEndRange : Data :=
  Data.Constr 0
    [ Data.Constr 0 [Data.Constr 1 [Data.I tallyEnd], Data.Constr 1 []]
    , Data.Constr 0 [Data.Constr 2 [], Data.Constr 1 []] ]

/-! ## Inputs -/

/-- A poll UTxO at `credHash`'s script address carrying `value`, with the tally
datum, at `ref`. Aiken's `is_proposal` demands *both* halves: a quantity-`1`
token under `proposalPolicy` and the payment credential
`Script(proposalPolicy)`. -/
def proposalInputAt (credHash : ByteString) (value : Value) (ref : TxOutRef) : TxInInfo :=
  { txInInfoOutRef := ref
    txInInfoResolved :=
      { txOutAddress := scriptAddress credHash
        txOutValue := value
        txOutDatum := .OutputDatum tallyDatum
        txOutReferenceScript := none } }

/-- The transaction's single poll: at the proposal policy's own script address,
carrying the NFT, at index 0. -/
def proposalInput : TxInInfo :=
  proposalInputAt proposalPolicy proposalNftValue (propRef 0)

/-- A second poll of the same DAO, at index 1: two simultaneous closures would
make this script's single approval ambiguous. -/
def secondProposalInput : TxInInfo :=
  proposalInputAt proposalPolicy proposalNftValue (propRef 1)

/-! ## The transaction under test -/

/-- A poll closure's `TxInfo`: the `inputs` spent with `redeemers` recorded, the
poll's one-shot token burned, the withdraw-0 that runs this script, and a
validity range after the tally deadline. Everything else is empty (`TxInfo`'s
option-valued fields are the prelude's `None`, `Constr 1 []`). -/
def closureTxInfo (inputs : List TxInInfo) (redeemers : List (ScriptPurpose × Redeemer)) : TxInfo :=
  { txInfoInputs := inputs
    txInfoReferenceInputs := []
    txInfoOutputs := []
    txInfoFee := 0
    txInfoMint := burnedValue
    txInfoTxCerts := []
    txInfoWdrl := withdrawal
    txInfoValidRange := afterTallyEndRange
    txInfoSignatories := []
    txInfoRedeemers := redeemers
    txInfoData := []
    txInfoId := txId
    txInfoVotes := []
    txInfoProposalProcedures := []
    txInfoCurrentTreasuryAmount := Data.Constr 1 []
    txInfoTreasuryDonation := Data.Constr 1 [] }

/-- The `Spend` redeemer map entry for `ref`: the purpose key the ledger emits
for a spent input, paired with its redeemer (`spend_redeemer` looks up exactly
this key). -/
def spendRedeemer (ref : TxOutRef) (redeemer : Redeemer) : ScriptPurpose × Redeemer :=
  (ScriptPurpose.Spending ref, redeemer)

/-! ## The contexts under test -/

/-- A context whose script info is the withdraw-0's own reward credential: the
only purpose this script answers. -/
def rewardingCtx (txInfo : TxInfo) : ScriptContext :=
  { scriptContextTxInfo := txInfo
    scriptContextRedeemer := unitRedeemer
    scriptContextScriptInfo := .RewardingScript (scriptCredential adminHash) }

/-- The accepted closure: exactly one poll, consumed with
`EndProposal { winner: Some(admin_hash) }` - the poll names this script. -/
def namesThisScriptCtx : ScriptContext :=
  rewardingCtx
    (closureTxInfo [proposalInput]
      [spendRedeemer (propRef 0) (endProposalRedeemer adminHash)])

/-- The same closure naming a different candidate instead. The context differs
from `namesThisScriptCtx` in exactly the winner inside the redeemer. -/
def anotherWinnerCtx : ScriptContext :=
  rewardingCtx
    (closureTxInfo [proposalInput]
      [spendRedeemer (propRef 0) (endProposalRedeemer otherHash)])

/-- The same closure with no winner: the poll closed without executing. -/
def noWinnerCtx : ScriptContext :=
  rewardingCtx
    (closureTxInfo [proposalInput]
      [spendRedeemer (propRef 0) noWinnerRedeemer])

/-- The same closure with two polls closed at once, each naming this script: the
single approval is ambiguous, so the authorizer refuses. -/
def twoPollsCtx : ScriptContext :=
  rewardingCtx
    (closureTxInfo
      [proposalInput, secondProposalInput]
      [ spendRedeemer (propRef 0) (endProposalRedeemer adminHash)
      , spendRedeemer (propRef 1) (endProposalRedeemer adminHash) ])

/-- The closure with a UTxO shaped like a poll but sitting behind *another*
script's address: the value carries the NFT, the credential is not the pinned
`proposal_policy`, so it is not a poll. -/
def imposterPollCtx : ScriptContext :=
  rewardingCtx
    (closureTxInfo
      [proposalInputAt otherHash proposalNftValue (propRef 0)]
      [spendRedeemer (propRef 0) (endProposalRedeemer adminHash)])

/-- The closure with a UTxO at the proposal policy's address that carries no
token under `proposal_policy`: half of `is_proposal` is missing. -/
def pollWithoutNftCtx : ScriptContext :=
  rewardingCtx
    (closureTxInfo
      [proposalInputAt proposalPolicy adaOnlyValue (propRef 0)]
      [spendRedeemer (propRef 0) (endProposalRedeemer adminHash)])

/-- The same with a *fungible* token of the proposal policy (quantity `2`):
`has_any_nft` demands a quantity-`1` token. -/
def fungiblePollCtx : ScriptContext :=
  rewardingCtx
    (closureTxInfo
      [proposalInputAt proposalPolicy proposalFungibleValue (propRef 0)]
      [spendRedeemer (propRef 0) (endProposalRedeemer adminHash)])

/-- A bare withdrawal far away from any poll: zero polls. -/
def noPollCtx : ScriptContext := rewardingCtx (closureTxInfo [] [])

/-- The same closure whose poll is consumed with `TallyVotes` instead of
`EndProposal`: a valid `ProposalRedeemer`, refused by the single-arm `when`. -/
def nonClosureRedeemerCtx : ScriptContext :=
  rewardingCtx
    (closureTxInfo [proposalInput] [spendRedeemer (propRef 0) tallyVotesRedeemer])

/-- The same closure with no redeemer recorded for the poll's own reference:
`spend_redeemer` finds nothing and fails the transaction. -/
def missingRedeemerCtx : ScriptContext :=
  rewardingCtx (closureTxInfo [proposalInput] [])

/-- The accepted closure invoked under the **spend** purpose instead: the script
deployed as the proposal validator's policy. The wrapper's `else(_) { fail }`
refuses it. -/
def spendPurposeCtx : ScriptContext :=
  { namesThisScriptCtx with
    scriptContextScriptInfo := .SpendingScript (propRef 0) (some tallyDatum) }

/-- The accepted closure invoked under the **mint** purpose instead. The wrapper
refuses it. -/
def mintPurposeCtx : ScriptContext :=
  { namesThisScriptCtx with scriptContextScriptInfo := .MintingScript proposalPolicy }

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

/-- **Completeness.** A closure that spends exactly one poll and consumes it with
`EndProposal { winner: Some(admin_hash) }` is accepted, run as the withdraw-0 at
the wallet's `admin` credential: the DAO approved, and the wallet's script-based
authorization passes. -/
theorem names_this_script_accepts : accepts namesThisScriptCtx := by
  blaster

/-- **Robustness.** The same closure naming a different candidate is rejected:
the approval is bound to *this* script's own hash, not merely to "a poll closed". -/
theorem another_winner_rejected : rejects anotherWinnerCtx := by
  blaster

/-- **Robustness.** The same closure with `EndProposal { winner: None }` - a poll
that closed without executing anything - is rejected. -/
theorem no_winner_rejected : rejects noWinnerCtx := by
  blaster

/-- **Robustness.** Two polls closed at once, each naming this script, are
rejected: the single approval would otherwise be ambiguous between closures. -/
theorem two_simultaneous_polls_rejected : rejects twoPollsCtx := by
  blaster

/-- **Robustness.** A UTxO shaped like a poll but sitting behind another script's
address is not a poll: `is_proposal` demands the payment credential
`Script(proposal_policy)`, so the closure has no poll and returns `False`. -/
theorem imposter_poll_rejected : rejects imposterPollCtx := by
  blaster

/-- **Robustness.** A UTxO at the pinned policy's address that carries no token
under that policy is not a poll either: `has_any_nft` fails, so the closure has
no poll. -/
theorem poll_without_the_nft_rejected : rejects pollWithoutNftCtx := by
  blaster

/-- **Robustness.** The same with a *fungible* token of the proposal policy
(quantity `2`): `has_any_nft` demands a quantity-`1` token, so this too is not a
poll. -/
theorem fungible_token_is_not_a_poll_rejected : rejects fungiblePollCtx := by
  blaster

/-- **Robustness.** A bare withdrawal far away from any poll is rejected: zero
polls means zero approval. -/
theorem no_poll_rejected : rejects noPollCtx := by
  blaster

/-- **Robustness.** The poll consumed with `TallyVotes` is rejected: that is a
valid `ProposalRedeemer`, so the cast succeeds and the single-arm `when` returns
`False` - only a genuine `EndProposal` closure can approve. -/
theorem non_end_proposal_redeemer_rejected : rejects nonClosureRedeemerCtx := by
  blaster

/-- **Robustness.** The poll spent with no redeemer recorded for its own
reference is rejected: `spend_redeemer`'s `expect Some(r)` fails the transaction
rather than returning `False`, because there is nothing to match at all. -/
theorem missing_redeemer_rejected : rejects missingRedeemerCtx := by
  blaster

/-- **Robustness (the wrapper).** The accepted closure invoked under the **spend**
purpose is rejected: the script answers only `RewardingScript`, so the spend
purpose takes `else(_) { fail }`. The context differs from
`names_this_script_accepts` in exactly `scriptContextScriptInfo`. -/
theorem spend_purpose_rejected : rejects spendPurposeCtx := by
  blaster

/-- **Robustness (the wrapper).** The accepted closure invoked under the **mint**
purpose is rejected by the same dispatch. The context differs from
`names_this_script_accepts` in exactly `scriptContextScriptInfo`. -/
theorem mint_purpose_rejected : rejects mintPurposeCtx := by
  blaster

end Formal.Treasury.Admin.Datum
