/-
DAO smoke validator - CLOSE-POSITION path (mint handler).

Properties about the compiled `mint` handler of `on-chain/validators/dao_smoke.ak`
when the redeemer is `StakeTokenRedeemer.CloseStakePosition`. That path calls the
contracts-library `validate_close_position`, which requires the transaction's
mint field to carry **exactly one** token under the validator's own policy, with
quantity `-1` (a single NFT burn).

`dao_smoke` is a *parameterized* validator (two type parameters, `PolicyId` and
`AssetName`), so the compiled program has three top-level lambdas -
`\staked_token_policy -> \staked_token_name -> \ctx` - and the parameters are
applied as `Data` (`unBData` is applied to them in the program). `run` applies
both parameters and the script context to the compiled program.

- Completeness: burning exactly one NFT is accepted.
- Robustness:   a mint with no token under the policy is rejected.
-/
import Blaster
import PlutusCore.UPLC
import CardanoLedgerApi.V3
import CardanoLedgerApi.V1.Time
import Formal.Common
import Formal.DaoSmoke.Script

namespace Formal.DaoSmoke.Close

open PlutusCore.UPLC.Term (Program Const)
open PlutusCore.ByteString (ByteString)
open PlutusCore.Data (Data)
open CardanoLedgerApi.IsData.Class (IsData toTerm)
open CardanoLedgerApi.V3 (Redeemer ScriptContext TxInfo Value)
open Formal.DaoSmoke.Script (mintValidator)
open PlutusCore.UPLC.CekMachine (cekExecuteProgram)

/-- The validator's own policy id (`own_policy`). -/
def policy : ByteString := "stake_policy_28bytes_here!!!!"

/-- The validator's `staked_token_name` parameter. -/
def tokenName : ByteString := "stake_position_nft_name!!!!"

/-- `StakeTokenRedeemer.CloseStakePosition` = `Constr 1 []`. -/
def closeRedeemer : Redeemer := Data.Constr 1 []

/-- A `Value` with a single native asset `(policy, name) ↦ qty`. -/
def mintOf (policy name : ByteString) (qty : Int) : Value :=
  [(Data.B policy, Data.Map [(Data.B name, Data.I qty)])]

/-- A `TxInfo` that differs from the trivial one only in its mint field. -/
def baseTxInfo (mint : Value) : TxInfo :=
  { txInfoInputs := []
    txInfoReferenceInputs := []
    txInfoOutputs := []
    txInfoFee := 0
    txInfoMint := mint
    txInfoTxCerts := []
    txInfoWdrl := []
    txInfoValidRange := IsData.toData (CardanoLedgerApi.V1.Time.after 0)
    txInfoSignatories := []
    txInfoRedeemers := []
    txInfoData := []
    txInfoId := "txid_placeholder_32bytes!!!!!!!!"
    txInfoVotes := []
    txInfoProposalProcedures := []
    txInfoCurrentTreasuryAmount := IsData.toData (none : Option Int)
    txInfoTreasuryDonation := IsData.toData (none : Option Int) }

/-- A mint-script context: own policy, `CloseStakePosition` redeemer, `mint`. -/
def mkCloseCtx (mint : Value) : ScriptContext :=
  { scriptContextTxInfo := baseTxInfo mint
    scriptContextRedeemer := closeRedeemer
    scriptContextScriptInfo := .MintingScript policy }

/-- Run the compiled `mint` handler on `ctx`, applying the validator's two type
parameters (`staked_token_policy`, `staked_token_name`) as `Data`. -/
def run (ctx : ScriptContext) :=
  cekExecuteProgram mintValidator
    [toTerm (Data.B policy), toTerm (Data.B tokenName), toTerm ctx] 5000000

/-- The compiled validator **accepts** `ctx` (halts with unit). -/
def accepts (ctx : ScriptContext) : Prop := run ctx = .Halt (.VCon Const.Unit)

/-- The compiled validator **rejects** `ctx`. -/
def rejects (ctx : ScriptContext) : Prop := ¬ accepts ctx

/-- **Completeness.** Burning exactly one NFT under the policy (quantity `-1`)
is accepted by the compiled `mint` handler. -/
theorem close_accepts :
    accepts (mkCloseCtx (mintOf policy tokenName (-1))) := by
  blaster

/-- **Robustness.** A `CloseStakePosition` whose mint carries no token under the
policy is rejected. -/
theorem close_rejects_empty :
    rejects (mkCloseCtx []) := by
  blaster

end Formal.DaoSmoke.Close
