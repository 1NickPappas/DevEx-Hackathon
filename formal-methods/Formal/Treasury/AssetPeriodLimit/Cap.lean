/-
Treasury per-asset epoch spending cap - WITHDRAW path (withdraw-0 handler).

Properties about the compiled `withdraw` handler of
`on-chain/validators/asset_period_limit.ak`. The validator is a thin wrapper:
it takes the wallet credential, the wallet NFT asset name, the period length,
the capped asset's policy id and name, and the per-period budget, and delegates
to `treasury/asset_period_limit_logic.validate_withdraw`. The measured outflow
is the net quantity of `(policy, asset_name)` at the wallet credential across
the NFT-bearing UTxOs (inputs minus outputs); lovelace is not measured.

The handler is a *delegated withdraw-0* script (a smart-wallet `spenders`
entry): the transaction spends the wallet UTxO and carries a reward withdrawal
at the script's own stake credential, which is what runs this code. So the
compiled handler has seven top-level lambdas

    \wallet -> \wallet_token_name -> \interval -> \policy -> \asset_name ->
    \max_spend -> \ctx

and the six parameters are applied as `Data` (the program `unBData`/`unIData`s
them). The handler reads its `account` argument out of `ctx`'s script info
(`RewardingScript`), NOT from a separate CEK argument.

The concrete context below mirrors `asset_period_limit_logic.test.ak`'s
`validate()` fixture: one NFT-bearing wallet input and one wallet output whose
inline `WalletDatum` lists the script's own hash in its `spenders` map with an
`AssetPeriodState`, and finite validity bounds inside a single period. `Pairs`
is encoded as a Plutus association map (the wire format the contracts library's
MeshJS clients emit for `WalletDatum`).

> [!IMPORTANT]
> Every association map in the context must list its keys in the ledger's
> canonical ascending-byte order. Aiken's `dict.get_or_else`
> (`aiken/collection/dict.do_get`) exits as soon as the key under the cursor is
> already `>=` the searched key, so a map written out of order resolves
> lookups to the default instead: payouts are then measured as `0` and the
> proofs become vacuous. The ledger always emits sorted maps, so this only has
> to be respected by hand-written fixtures like this one.

- Completeness: a spend that leaves the accumulated total at or under
  `max_spend`, with a matching state transition, is accepted.
- Robustness:   a spend that pushes the accumulated total over `max_spend` is
  rejected.

All statements are about these *concrete* contexts (a single spend each), not a
universally quantified rule; Blaster discharges them by symbolically executing
the CEK machine on the compiled bytecode.
-/
import Blaster
import PlutusCore.UPLC
import CardanoLedgerApi.V3
import CardanoLedgerApi.V1.Time
import Formal.Common
import Formal.Treasury.AssetPeriodLimit.Script

namespace Formal.Treasury.AssetPeriodLimit.Cap

open PlutusCore.UPLC.Term (Program Const)
open PlutusCore.ByteString (ByteString)
open PlutusCore.Data (Data)
open CardanoLedgerApi.IsData.Class (IsData toTerm)
open CardanoLedgerApi.V3
  (Address Credential OutputDatum Redeemer ScriptContext ScriptInfo TxId
   TxInInfo TxOut TxOutRef TxInfo Value)
open Formal.Treasury.AssetPeriodLimit.Script (withdrawValidator)
open PlutusCore.UPLC.CekMachine (cekExecuteProgram)

/-- The script's own stake credential hash (`own_hash`), i.e. the key of its
entry in the wallet datum's `spenders` map and the credential of the reward
withdrawal that runs this handler. -/
def ownHash : ByteString := "own_hash_28_bytes_long!!!!!!"

/-- The wallet's payment credential parameter (`wallet`). -/
def walletPolicy : ByteString := "wallet_hash_28_bytes_long!!!"

/-- The wallet's identifying NFT asset name parameter (`wallet_token_name`). -/
def walletTokenName : ByteString := "wallet"

/-- The period length parameter (`interval`), in milliseconds. -/
def interval : Int := 1000

/-- The capped asset's policy id parameter (`policy`). -/
def assetPolicy : ByteString := "asset_policy_28_bytes_long!!"

/-- The capped asset's name parameter (`asset_name`). -/
def assetName : ByteString := "USDCx"

/-- The per-period budget parameter (`max_spend`). -/
def maxSpend : Int := 100

/-- The transaction id of the (single) wallet input. -/
def txId : ByteString := "tx_id_placeholder_32_bytes!!!!!!"

/-- The wallet's payment credential: a `Script` credential with the wallet hash. -/
def scriptCredential (h : ByteString) : Credential := .ScriptCredential h

/-- The script's own credential, as it appears in `scriptContextScriptInfo`. -/
def ownCredential : Credential := scriptCredential ownHash

/-- The wallet address: the wallet script credential, no stake credential. -/
def walletAddress : Address :=
  { addressCredential := scriptCredential walletPolicy
    addressStakingCredential := none }

/-- A `Value` carrying the wallet NFT (`walletPolicy`/`walletTokenName`, exactly
1) plus `qty` of the capped asset (`assetPolicy`/`assetName`).

The entries are in the canonical map order the ledger emits (ascending key
bytes): `assetPolicy` (`"asset_..."`) sorts before `walletPolicy`
(`"wallet_..."`). Aiken's `dict.get_or_else` walks a dict with an early exit
that assumes that order. -/
def walletValue (qty : Int) : Value :=
  [ (Data.B assetPolicy, Data.Map [(Data.B assetName, Data.I qty)])
  , (Data.B walletPolicy, Data.Map [(Data.B walletTokenName, Data.I 1)]) ]

/-- `AssetPeriodState { period, acc_spend }` as `Data` (`Constr 0 [period, acc]`). -/
def walletState (period accSpend : Int) : Data :=
  Data.Constr 0 [Data.I period, Data.I accSpend]

/-- `WalletDatum { spenders: [(own_hash, state)], depositors: [] }` as `Data`
(`Constr 0 [spenders, depositors]`, each a Plutus association map). -/
def walletDatum (period accSpend : Int) : Data :=
  Data.Constr 0
    [ Data.Map [(Data.B ownHash, walletState period accSpend)]
    , Data.Map [] ]

/-- The NFT-bearing wallet output: the wallet address, the wallet NFT plus
`qty` of the capped asset, and an inline `WalletDatum` recording the state
`(period, accSpend)`. -/
def walletOutput (qty period accSpend : Int) : TxOut :=
  { txOutAddress := walletAddress
    txOutValue := walletValue qty
    txOutDatum := .OutputDatum (walletDatum period accSpend)
    txOutReferenceScript := none }

/-- The NFT-bearing wallet input, resolving the given output. -/
def walletInput (qty period accSpend : Int) : TxInInfo :=
  { txInInfoOutRef := { txOutRefId := txId, txOutRefIdx := 0 }
    txInInfoResolved := walletOutput qty period accSpend }

/-- The transaction's validity range: `[1500, 1500]`, whose (closed) period is
`(1500 / 1000 + 1) * 1000 = 2000`. -/
def validRange : Data :=
  IsData.toData (CardanoLedgerApi.V1.Time.between 1500 1500)

/-- The transaction's `TxInfo`: the given inputs and outputs, empty everywhere
else (no certificates, no mint, no reference inputs, ...). -/
def baseTxInfo (inputs : List TxInInfo) (outputs : List TxOut) : TxInfo :=
  { txInfoInputs := inputs
    txInfoReferenceInputs := []
    txInfoOutputs := outputs
    txInfoFee := 0
    txInfoMint := []
    txInfoTxCerts := []
    txInfoWdrl := [(ownCredential, 0)]
    txInfoValidRange := validRange
    txInfoSignatories := []
    txInfoRedeemers := []
    txInfoData := []
    txInfoId := txId
    txInfoVotes := []
    txInfoProposalProcedures := []
    txInfoCurrentTreasuryAmount := IsData.toData (none : Option Int)
    txInfoTreasuryDonation := IsData.toData (none : Option Int) }

/-- A withdraw-0 context: the transaction spends the NFT-bearing wallet UTxO
(its input) and recreates it (its output), while this script itself is invoked
by a reward withdrawal at its own stake credential, i.e. its script info is
`RewardingScript ownCredential`; the ledger-level trigger for that is the
zero-quantity entry in `txInfoWdrl` for the same credential. The handler's own
logic never reads `txInfoWdrl`, so dropping the entry leaves the proofs
unchanged. -/
def mkCtx
    (assetIn periodIn accIn assetOut periodOut accOut : Int) : ScriptContext :=
  { scriptContextTxInfo :=
      baseTxInfo [walletInput assetIn periodIn accIn]
        [walletOutput assetOut periodOut accOut]
    scriptContextRedeemer := Data.Constr 0 []
    scriptContextScriptInfo := .RewardingScript ownCredential }

/-- Run the compiled `withdraw` handler on `ctx`, applying the validator's six
parameters as `Data`: `wallet`, `wallet_token_name`, `interval`, `policy`,
`asset_name`, `max_spend`, then the `ScriptContext`. -/
def runWith (ival ms : Int) (ctx : ScriptContext) :=
  cekExecuteProgram withdrawValidator
    [ toTerm (Data.Constr 1 [Data.B walletPolicy])
    , toTerm (Data.B walletTokenName)
    , toTerm (Data.I ival)
    , toTerm (Data.B assetPolicy)
    , toTerm (Data.B assetName)
    , toTerm (Data.I ms)
    , toTerm ctx ] 5000000

/-- The handler run with the validator's nominal parameters. -/
def run (ctx : ScriptContext) := runWith interval maxSpend ctx

/-- The compiled validator **accepts** `ctx` (halts with unit). -/
def accepts (ctx : ScriptContext) : Prop := run ctx = .Halt (.VCon Const.Unit)

/-- The compiled validator **rejects** `ctx`. -/
def rejects (ctx : ScriptContext) : Prop := ¬ accepts ctx

/-- A within-cap spend: 100 units of the capped asset in, 60 out, so the
outflow is 40; the wallet's stored period `2000` already accumulated `30`, so
the charged total is `70 <= max_spend = 100`, and the output datum records the
matching next state `{ period: 2000, acc_spend: 70 }`. -/
def withinCapCtx : ScriptContext := mkCtx 100 2000 30 60 2000 70

/-- An over-cap spend: the same 40-unit outflow on top of `80` already spent
charges `120 > max_spend = 100`, even though the output datum is the honest
continuation `{ period: 2000, acc_spend: 120 }`. -/
def overCapCtx : ScriptContext := mkCtx 100 2000 80 60 2000 120

/-- **Completeness.** A spend whose accumulated outflow stays at or under
`max_spend`, with a state transition matching the logic, is accepted. -/
theorem within_cap_accepts : accepts withinCapCtx := by
  blaster

/-- **Robustness.** A spend whose accumulated outflow exceeds `max_spend` is
rejected. -/
theorem over_cap_rejects : rejects overCapCtx := by
  blaster

/-- **Parameter guard.** A zero period length fails `params_valid`, so even an
otherwise well-formed within-cap spend is rejected. -/
theorem params_zero_interval_rejects :
    ¬ (runWith 0 maxSpend withinCapCtx = .Halt (.VCon Const.Unit)) := by
  blaster

end Formal.Treasury.AssetPeriodLimit.Cap
