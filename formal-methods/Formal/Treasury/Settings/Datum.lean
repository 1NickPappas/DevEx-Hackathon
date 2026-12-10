/-
Treasury settings - the datum predicate, proved on the compiled `mint` handler
(MINT path).

Properties about the compiled `mint` handler of
`on-chain/validators/treasury_settings.ak`. The validator is a four-parameter
multivalidator (`seed_utxo`, `propose_auth`, `apply_auth`,
`settings_token_name`) whose `mint` handler delegates to the contracts-library
`settings` reference mint rule, handing it `treasury/settings.validate_datum`
as the datum predicate and `apply_auth` as the authorizing credential. So the
compiled handler has five top-level lambdas -

    \seed_utxo -> \propose_auth -> \apply_auth -> \settings_token_name -> \ctx

- and the four parameters are applied as `Data`. The handler's own redeemer
(`MintRedeemer.Mint { out_ix }`) and policy (`own_policy`) are read out of `ctx`
(`scriptContextRedeemer`, `scriptContextScriptInfo`), not passed as CEK
arguments.

`validate_datum` (`on-chain/lib/treasury/settings.ak`) admits a datum iff it is
`TreasurySettings`-shaped and `apply_delay >= min_apply_delay = 3_600_000` and
`0 <= fee.rate_bps <= max_fee_bps = 5_000`. As its `[!CAUTION]` says, a value of
the wrong shape *fails the transaction* instead of returning `False` - so an
ill-shaped datum is a rejection, never an acceptance.

## What the library's `validate_mint` demands of the context

(`contracts_library/settings/mint.ak`, reached via
`settings/reference.reference_mint`.)

  * **Mint.** `txInfoMint` carries **exactly one** token under the validator's
    own policy, named `settings_token_name`, with quantity **`+1`** (the launch
    mint; the reference rule pattern-matches a single-element map). Ada or
    other policies in the mint field are not checked here.
  * **Seed.** the `seed_utxo` parameter must be spent: some input's output
    reference equals it. This is what makes the instance one-shot (it is a
    validator parameter, not a redeemer field).
  * **Output at `out_ix`.** `txInfoOutputs !! out_ix` - `out_ix` coming from the
    redeemer (`MintRedeemer.Mint { out_ix }` = `Constr 0 [I out_ix]`, at
    `ctx.scriptContextRedeemer`) - must be the settings output, and the rule
    decodes it as a whole record: **inline** datum (not `NoDatum`, not a hash)
    and **no reference script**; payment credential exactly `Script(own_policy)`
    (the stake credential is unchecked); and a value passing `has_nft_strict`,
    i.e. exactly that one token plus at most ada (any other asset rejects).
  * **Datum the predicate sees.** the inline datum decodes as
    `SettingsDatum { current, next, next_apply }` and must satisfy
    `validate_datum(current)`, `next == None`, `next_apply == None`. So the
    predicate runs on **`current`** (the live settings value), not on the
    `SettingsDatum` wrapper; the launch leaves the pending slots empty.
  * **Authorization.** `is_authorized(apply_auth, txInfoSignatories,
    txInfoWdrl)`: with the `VerificationKey` credential this fixture uses, the
    `apply_auth` hash must be a transaction signatory. (With a `Script`
    credential it is instead the presence of a withdrawal keyed by it.)

## Fixture

The concrete context below mirrors the library's `settings.test.ak` mint
fixture. Every association map lists its keys in the ledger's canonical
ascending-byte order: Aiken's `dict.get_or_else` early-exits once the key under
the cursor is `>=` the searched key, so an out-of-order map silently resolves
lookups to the default (quantities read `0`, `get` returns `None`) and the
theorems become vacuous. `Value` and `Pairs` are Plutus association maps
(`Data.Map`), not lists of pairs.

> [!IMPORTANT]
> The prelude's `Option` wire encoding is `None = Constr 1 []`,
> `Some(x) = Constr 0 [x]` (NOT `None = 0`), the same order as the
> `CardanoLedgerApi` `IsData (Option a)` instance used here. Verified with
> `aiken uplc eval` on this very fixture: encoding the datum's
> `next`/`next_apply` as `Constr 0 []` makes the *decoder* fail, and all four
> theorems below hold vacuously.

- Completeness: a well-formed `TreasurySettings` at the floor delay
  (`min_apply_delay`) with a mid-band fee rate (`500` bps) is accepted.
- Robustness:   the same settings with exactly one field out of band
  (`apply_delay = min_apply_delay - 1`, `apply_delay = 0`, or
  `rate_bps = max_fee_bps + 1`) are rejected.

All statements are about these *concrete* contexts (one launch each), not a
universally quantified rule; Blaster discharges them by symbolically executing
the CEK machine on the compiled bytecode. Each rejection twin is built by the
same `mkCtx` as the accepted one, differing in exactly the one field under
test, so its rejection can only come from that check.
-/
import Blaster
import PlutusCore.UPLC
import CardanoLedgerApi.V3
import Formal.Common
import Formal.Treasury.Settings.Script

namespace Formal.Treasury.Settings.Datum

open PlutusCore.UPLC.Term (Program Const)
open PlutusCore.ByteString (ByteString)
open PlutusCore.Data (Data)
open CardanoLedgerApi.IsData.Class (IsData toTerm)
open CardanoLedgerApi.V3
  (Address Credential OutputDatum Redeemer ScriptContext ScriptInfo TxId TxInInfo
   TxOut TxOutRef TxInfo Value)
open Formal.Treasury.Settings.Script (mintValidator)
open PlutusCore.UPLC.CekMachine (cekExecuteProgram)

/-! ## The validator's parameters and the fixture's constants -/

/-- The transaction id of the one-shot seed UTxO (`seed_utxo`, part 1). -/
def seedTxId : ByteString := "seed_tx_id_32_bytes_long!!!!!!!!"

/-- The output index of the seed UTxO (`seed_utxo`, part 2). -/
def seedIndex : Int := 0

/-- The validator's own policy id (`own_policy`, read by the handler out of
`scriptContextScriptInfo = MintingScript own_policy`). -/
def ownPolicy : ByteString := "own_policy_28_bytes_long!!!!"

/-- The settings-NFT asset name (`settings_token_name`). -/
def settingsTokenName : ByteString := "treasury_settings"

/-- The `apply_auth` parameter: the credential that authorizes the launch
(a `VerificationKey` credential, satisfied by a signature). -/
def applyAuthHash : ByteString := "apply_auth_vk_hash_28_bytes!"

/-- The `propose_auth` parameter (never read on the mint path). -/
def proposeAuthHash : ByteString := "propose_auth_hash_28_bytes!!"

/-- The settings datum's `fee.beneficiary` credential hash. -/
def beneficiaryHash : ByteString := "beneficiary_vk_hash_28_bytes"

/-- The seed UTxO's address hash (its datum and value are never read). -/
def seedAddressHash : ByteString := "seed_addr_28_bytes_long!!!!!"

/-- The pending transaction's id (`txInfoId`; never read on this path). -/
def txId : ByteString := "tx_id_placeholder_32_bytes!!!!!!"

/-- The redeemer's `out_ix`: the settings output is the first output. -/
def outIx : Int := 0

/-- `treasury/settings.min_apply_delay`: 1 hour, in milliseconds. -/
def minApplyDelay : Int := 3_600_000

/-- `treasury/settings.max_fee_bps`: 50%, in basis points. -/
def maxFeeBps : Int := 5_000

/-- The fee rate of the accepted twin: inside `[0, max_fee_bps]`. -/
def feeRateBps : Int := 500

/-! ## The context's pieces -/

/-- A `VerificationKey` credential: `Constr 0 [B hash]`. -/
def vkCredential (h : ByteString) : Credential := .PubKeyCredential h

/-- A `Script` credential: `Constr 1 [B hash]`. -/
def scriptCredential (h : ByteString) : Credential := .ScriptCredential h

/-- The seed UTxO reference (`OutputReference` = `Constr 0 [B txid, I index]`). -/
def seedOutRef : TxOutRef := { txOutRefId := seedTxId, txOutRefIdx := seedIndex }

/-- `MintRedeemer.Mint { out_ix }` = `Constr 0 [I out_ix]`. -/
def mintRedeemer : Redeemer := Data.Constr 0 [Data.I outIx]

/-- `FeeTerms { beneficiary, rate_bps }` as `Data`
(`Constr 0 [<Credential>, I rate]`). -/
def feeTermsData (beneficiary : Credential) (rateBps : Int) : Data :=
  Data.Constr 0 [IsData.toData beneficiary, Data.I rateBps]

/-- `TreasurySettings { apply_delay, fee }` as `Data`
(`Constr 0 [I delay, <FeeTerms>]`). This is the value `validate_datum` runs on. -/
def treasurySettingsData (applyDelay rateBps : Int) : Data :=
  Data.Constr 0
    [Data.I applyDelay, feeTermsData (vkCredential beneficiaryHash) rateBps]

/-- `SettingsDatum { current, next, next_apply }` as `Data`, in the library's
launch shape: the pending slots are `None` (`Constr 1 []`). -/
def settingsDatumData (current : Data) : Data :=
  Data.Constr 0 [current, Data.Constr 1 [], Data.Constr 1 []]

/-- `qty` ada as a `Value` entry. The ada policy id is `""`, which sorts first
in canonical ascending-byte key order. -/
def ada (qty : Int) : Data × Data :=
  (Data.B "", Data.Map [(Data.B "", Data.I qty)])

/-- The settings output's address: payment credential `Script(own_policy)`, no
stake credential. -/
def settingsAddress : Address :=
  { addressCredential := scriptCredential ownPolicy
    addressStakingCredential := none }

/-- The settings output's value: the settings NFT (exactly 1) plus ada.
`has_nft_strict` tolerates ada and rejects every other asset. -/
def settingsValue : Value :=
  [ ada 2_000_000
  , (Data.B ownPolicy, Data.Map [(Data.B settingsTokenName, Data.I 1)]) ]

/-- The settings output at `out_ix`: the validator's own address, the NFT value,
an inline `SettingsDatum`, and no reference script. The predicate runs on this
inline datum's `current` field. -/
def settingsOutput (current : Data) : TxOut :=
  { txOutAddress := settingsAddress
    txOutValue := settingsValue
    txOutDatum := .OutputDatum (settingsDatumData current)
    txOutReferenceScript := none }

/-- The spent seed UTxO. Only its output reference is read (`find_input`). -/
def seedInput : TxInInfo :=
  { txInInfoOutRef := seedOutRef
    txInInfoResolved :=
      { txOutAddress :=
          { addressCredential := scriptCredential seedAddressHash
            addressStakingCredential := none }
        txOutValue := [ada 1]
        txOutDatum := .NoOutputDatum
        txOutReferenceScript := none } }

/-- The launch's mint: exactly one `settings_token_name` under `own_policy`,
quantity `+1`. -/
def mintedValue : Value :=
  [(Data.B ownPolicy, Data.Map [(Data.B settingsTokenName, Data.I 1)])]

/-- Aiken's `interval.everything`: `Interval { lower_bound: -inf (inclusive),
upper_bound: +inf (inclusive) }` (`IntervalBoundType` is
`NegativeInfinity | Finite | PositiveInfinity`). Never read on this path. -/
def everythingRange : Data :=
  Data.Constr 0
    [ Data.Constr 0 [Data.Constr 0 [], Data.Constr 1 []]
    , Data.Constr 0 [Data.Constr 2 [], Data.Constr 1 []] ]

/-- The transaction's `TxInfo`: the seed input spent, the settings output
created, the NFT minted, and `apply_auth`'s hash among the signatories.
Everything else is empty. -/
def baseTxInfo (current : Data) : TxInfo :=
  { txInfoInputs := [seedInput]
    txInfoReferenceInputs := []
    txInfoOutputs := [settingsOutput current]
    txInfoFee := 0
    txInfoMint := mintedValue
    txInfoTxCerts := []
    txInfoWdrl := []
    txInfoValidRange := everythingRange
    txInfoSignatories := [applyAuthHash]
    txInfoRedeemers := []
    txInfoData := []
    txInfoId := txId
    txInfoVotes := []
    txInfoProposalProcedures := []
    txInfoCurrentTreasuryAmount := Data.Constr 1 []
    txInfoTreasuryDonation := Data.Constr 1 [] }

/-- A launch context whose settings datum is `TreasurySettings`-shaped with the
given `apply_delay` and `fee.rate_bps` (same beneficiary, no pending change).
The redeemer is `Mint { out_ix }` and the script info is
`MintingScript own_policy`; the transaction spends the seed UTxO at `out_ix = 0`
and mints the settings NFT into the output there. -/
def mkCtx (applyDelay rateBps : Int) : ScriptContext :=
  { scriptContextTxInfo := baseTxInfo (treasurySettingsData applyDelay rateBps)
    scriptContextRedeemer := mintRedeemer
    scriptContextScriptInfo := .MintingScript ownPolicy }

/-- Run the compiled `mint` handler on `ctx`, applying the validator's four
parameters as `Data`: `seed_utxo`, `propose_auth`, `apply_auth`,
`settings_token_name`, then the `ScriptContext`. -/
def runWith
    (seed : TxOutRef) (proposeAuth applyAuth : Credential) (name : ByteString)
    (ctx : ScriptContext) :=
  cekExecuteProgram mintValidator
    [toTerm seed, toTerm proposeAuth, toTerm applyAuth, toTerm name, toTerm ctx]
    5000000

/-- The handler run with the validator's nominal parameters. -/
def run (ctx : ScriptContext) :=
  runWith seedOutRef (vkCredential proposeAuthHash) (vkCredential applyAuthHash)
    settingsTokenName ctx

/-- The compiled validator **accepts** `ctx` (halts with unit). -/
def accepts (ctx : ScriptContext) : Prop := run ctx = .Halt (.VCon Const.Unit)

/-- The compiled validator **rejects** `ctx`. -/
def rejects (ctx : ScriptContext) : Prop := ¬ accepts ctx

/-! ## The contexts under test -/

/-- A sane policy: the floor delay `3_600_000` and `500` bps of fee. -/
def saneCtx : ScriptContext := mkCtx minApplyDelay feeRateBps

/-- The same policy one millisecond under the floor. -/
def subFloorDelayCtx : ScriptContext := mkCtx (minApplyDelay - 1) feeRateBps

/-- The same policy with a zero delay (a timelock removable at will). -/
def zeroDelayCtx : ScriptContext := mkCtx 0 feeRateBps

/-- The same policy with a fee rate one bp over the band. -/
def outOfBandRateCtx : ScriptContext := mkCtx minApplyDelay (maxFeeBps + 1)

/-! ## Theorems -/

/-- **Completeness.** A well-formed `TreasurySettings` at the floor delay with a
mid-band fee rate is accepted: the launch succeeds and the predicate admits it. -/
theorem sane_datum_accepts : accepts saneCtx := by
  blaster

/-- **Robustness.** The same policy one millisecond under `min_apply_delay` is
rejected: a timelock is never dropped below the floor. -/
theorem sub_floor_delay_rejects : rejects subFloorDelayCtx := by
  blaster

/-- **Robustness.** The same policy with `rate_bps = max_fee_bps + 1` is
rejected: the service fee can never be raised out of its band. -/
theorem out_of_band_rate_rejects : rejects outOfBandRateCtx := by
  blaster

/-- **Robustness.** The same policy with a zero delay is rejected (cheapest
sub-case of the floor: the floor is strictly positive). -/
theorem zero_delay_rejects : rejects zeroDelayCtx := by
  blaster

end Formal.Treasury.Settings.Datum
