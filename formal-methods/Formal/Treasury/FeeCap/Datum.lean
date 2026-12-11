/-
Treasury fee cap - the service-fee rate cap, proved on the compiled `withdraw`
and `publish` handlers.

Properties about the compiled handlers of
`on-chain/validators/treasury_fee_cap.ak`, the stateless delegated withdraw-0
script of a treasury wallet (`Data = 0`, like the library's `fee_cap`: it
inspects the transaction rather than carrying state). The validator is a
*parameterized* multivalidator with four parameters (`wallet`,
`wallet_token_name`, `settings_policy`, `settings_token_name`), so the compiled
program has five top-level lambdas -

    \wallet -> \wallet_token_name -> \settings_policy -> \settings_token_name -> \ctx

- and the four parameters are applied as `Data`. The handlers' own redeemer,
certificate, account and transaction are read out of `ctx`
(`scriptContextRedeemer`, `scriptContextScriptInfo`), not passed as CEK
arguments. Note the arity: four parameters plus the context, where
`Formal/Treasury/Registry/Datum.lean` applies five parameters plus the context
and `Formal/Treasury/Apply/Datum.lean` one.

## The wrapper layer, which `aiken check` never reaches

`aiken build -u` dumps the *whole* compiled multivalidator once per purpose it
declares, and for this validator
`artifacts/treasury_fee_cap.treasury_fee_cap.publish.uplc`,
`...withdraw.uplc` and `...else.uplc` are byte-identical (`plutus.json` gives all
three the hash `0df6b474…`). So the flat under test is the wrapper: the
`publish` dispatch, the `withdraw` dispatch and the `else(_) { fail }` arm. The
Aiken tests reach neither - they call `treasury/fee_cap.fee_within_rate` (and
`params_valid`) directly - and the wrapper is what decides which body runs, so
this module proves **both** handled purposes: the accepted withdraw context is
run under `RewardingScript (Script fee_cap_hash)`, the accepted registration
under `CertifyingScript 0 (RegisterCredential …)` (Aiken's `Publishing`), and
`spend_purpose_rejected` / `mint_purpose_rejected` reuse the accepted withdraw
transaction unchanged while moving only the script info, so a rejection there
can only come from the dispatch.

## The `withdraw` predicate: `reference_withdraw`, which composes three checks

The withdraw body is

    expect Script(own_hash) = account
    withdrawal.reference_withdraw(self, wallet, wallet_token_name, own_hash,
                                  withdrawal.Spender,
                                  fn(t) { fee_within_rate(t, wallet, wallet_token_name,
                                                          settings_policy, settings_token_name) })

(`on-chain/validators/treasury_fee_cap.ak`), and the library's
`reference_withdraw` (`contracts_library/smart_wallet/withdrawal.ak`) is

    role_stateless_unchanged(Spender, ...) && rule(self)

  * **`role_stateless_unchanged`** reads this script's own `Data` out of the
    `spenders` map of the **NFT-bearing wallet UTxO**, on both legs
    (`own_withdrawal_data_in` over the inputs, `own_withdrawal_data` over the
    outputs), and requires it to be the raw `Data` `0`. This is the "stateless"
    half of the validator's doc comment, and it is **not** reached by the unit
    tests: their wallet outputs carry an empty `spenders` map, which the
    compiled handler refuses. The readers `expect` the wallet UTxO to be present
    on the side they read, with an inline `WalletDatum` whose map lists
    `own_hash` - hence `wallet_output_without_own_entry_rejected`.
  * **`fee_within_rate`** (`on-chain/lib/treasury/fee_cap.ak`) first reads the
    community's terms from the **settings UTxO** - a *reference input* holding
    the settings NFT, whose `current` must cast to `TreasurySettings`; a missing
    reference input or a malformed datum **fails the transaction**
    (`missing_settings_reference_rejected`). It then requires
    `params_valid(rate_bps)` (`0 <= rate <= max_fee_bps = 5_000`), and for every
    asset the beneficiary receives the exact integer bound
    `amount * 10_000 <= rate_bps * max(moved, 0)`, where `moved` is the wallet's
    net outflow of that asset. Ada is bounded like any other asset, and any
    asset with no net outflow has a zero budget (`no_movement_no_fee_rejected`,
    `a_token_fee_needs_that_token_to_move_rejected`). The amount bounded is what
    the **named beneficiary** receives: `received` filters outputs by the
    settings' beneficiary credential, so a payment elsewhere is an ordinary
    outflow (`a_fee_to_a_third_party_does_not_count_accepts`). No price, yield or
    valuation is consulted - the cap bounds an off-chain computation's result.
  * the wallet's UTxOs are located by `sum_at_credential`, which `expect`s a
    **`Script`** credential and counts only NFT-bearing outputs at it: the
    parameter must be a script credential (`key_wallet_credential_rejected`) and
    the wallet must sit at its own address.

## The `publish` predicate: registering the canonical stateless marker

`reference_publish` matches the certificate from the `ScriptInfo`:

    RegisterCredential { credential: Script(own_hash), .. } ->
      stateless_data_valid(own_spenders_data)          -- must be exactly `0`
    UnregisterCredential { credential: Script(own_hash), .. } ->
      own_removed(...) || script_reregistered(...)
    _ -> fail

The `RegisterCredential` arm reads the script's *own* `Data` from the wallet
**output** datum (this is the registration: the script joins the wallet) and
requires it to be the raw `Data` `0`, exactly the "Stateless (`Data = 0`)"
contract the validator's doc comment states
(`publish_register_accepts`, `publish_register_with_noncanonical_data_rejected`).
The `UnregisterCredential` arm accepts only when the script is actually leaving
the wallet (`own_removed`: listed in the input datum, absent from the output
datum) or when the same transaction re-registers it - so a spender still listed
in the wallet cannot be unregistered out of band
(`publish_unregister_while_listed_rejected`). Any other certificate
(`UpdateDelegateRepresentative` here) **fails the transaction**
(`publish_of_another_certificate_rejected`).

## Fixture

The concrete contexts mirror `on-chain/lib/treasury/fee_cap.test.ak`, extended
where the compiled handler demands more than the pure rule does (the wallet
datum must list `own_hash`). Every association map lists its keys in the
ledger's canonical ascending-byte order: Aiken's `dict.get_or_else` early-exits
once the key under the cursor is `>=` the searched key, so an out-of-order map
silently resolves lookups to the default and the theorems become vacuous. The
policy constants are chosen so that this order is visible in the literal:
`""` (ada) < `"usdcx_policy…"` < `"wallet_policy…"`. `Value` and `Pairs` are
Plutus association maps (`Data.Map`), not lists of pairs.

> [!IMPORTANT]
> The certificate encoding was read back from the Aiken compiler, not guessed:
> `RegisterCredential { credential, deposit: Never }` is
> `Constr 0 [credential, Constr 1 []]` and `UnregisterCredential` is
> `Constr 1 [credential, Constr 1 []]` - Aiken's `Never` field, like the
> ledger's `None` deposit, is `Constr 1 []`. That is exactly the
> `CardanoLedgerApi.V3.TxCert.TxCert.TxCertRegStaking` /
> `TxCert.TxCertUnRegStaking` encoding with `none`, so the fixtures build
> certificates from the ledger API's own `TxCert` (`TxCert.TxCertRegStaking`).

- Completeness (withdraw): a spend that moves 100 ada of the wallet's 200 ada
  and pays the community's beneficiary 1 ada at 500 bps is accepted; so is the
  same spend paying nothing, one that bounds a token fee exactly at the rate
  boundary, and one whose over-cap payment goes to a *third party* rather than
  the beneficiary.
- Robustness (withdraw): the same spend with a 6 ada fee, a token fee one over
  the rate, a fee with no wallet movement, a zero rate, an out-of-range rate, a
  token fee whose token did not move, no settings reference input, a *key*
  wallet credential, or a wallet output whose datum does not list this script is
  rejected.
- Completeness (publish): registering this script in the wallet's `spenders`
  map with the canonical `Data` `0` is accepted.
- Robustness (publish): a registration whose own `Data` is not `0`, a
  registration whose wallet output datum does not list this script, an
  unregistration while the script is still listed in the wallet, and a
  certificate that is neither a registration nor an unregistration are
  rejected.
- Robustness (the wrapper): the accepted withdraw is rejected when the script is
  invoked under the spend or mint purpose (`else(_) { fail }`).

All statements are about these *concrete* contexts, not a universally quantified
rule; Blaster discharges them by symbolically executing the CEK machine on the
compiled bytecode. Each rejection twin is built from the accepted one, differing
in exactly the one field under test.
-/
import Blaster
import PlutusCore.UPLC
import CardanoLedgerApi.V3
import Formal.Common
import Formal.Treasury.FeeCap.Script

namespace Formal.Treasury.FeeCap.Datum

open PlutusCore.UPLC.Term (Program Const)
open PlutusCore.ByteString (ByteString)
open PlutusCore.Data (Data)
open CardanoLedgerApi.IsData.Class (IsData toTerm)
open CardanoLedgerApi.V3
  (Address Credential OutputDatum Redeemer ScriptContext ScriptInfo ScriptPurpose
   TxCert TxId TxInInfo TxOut TxOutRef TxInfo Value Withdrawals)
open Formal.Treasury.FeeCap.Script (withdrawValidator)
open PlutusCore.UPLC.CekMachine (cekExecuteProgram)

/-! ## The validator's parameters and the fixture's constants -/

/-- The `wallet` parameter: the wallet's own script hash. Applied as `Data`, a
`Script` credential (`Constr 1 [B hash]`), because `sum_at_credential` and the
wallet-datum readers `expect` a script credential. -/
def walletPolicy : ByteString := "wallet_policy_28_bytes_long!"

/-- The `wallet_token_name` parameter: the wallet's one-shot NFT. -/
def walletTokenName : ByteString := "wallet"

/-- The `settings_policy` parameter: the settings instance's own hash, whose
`current` carries the community's fee terms (28 bytes). -/
def settingsPolicy : ByteString := "settings_policy_28_bytes_ok!"

/-- The `settings_token_name` parameter: the settings instance's one-shot NFT. -/
def settingsTokenName : ByteString := "settings"

/-- This script's own hash: the withdraw-0 credential it runs under and the
entry it occupies in the wallet's `spenders` map (28 bytes). -/
def feeCapHash : ByteString := "fee_cap_hash_28_bytes_long!!"

/-- Another 28-byte hash, used as a delegate representative's credential in the
`publish` fixture and as a datum hash in an unused helper position. -/
def otherHash : ByteString := "other_spender_hash_28_bytes="

/-- The community's fee beneficiary (28 bytes): a `Script` credential in the
settings datum, exactly as `fee_cap.test.ak` wires it. -/
def beneficiaryHash : ByteString := "beneficiary_vk_hash_28_bytes"

/-- A third party's key hash: a payer that is not the community's beneficiary. -/
def thirdPartyHash : ByteString := "third_party_vk_hash_28_bytes"

/-- The replayed asset's policy id: `USDCx` in the unit tests, a stand-in for a
treasury position (28 bytes). -/
def usdcxPolicy : ByteString := "usdcx_policy_28_bytes_long!!"

/-- The replayed asset's name. -/
def usdcxName : ByteString := "USDCx"

/-- The pending transaction's id (`txInfoId`; never read on these paths). -/
def txId : ByteString := "tx_id_placeholder_32_bytes!!!!!!"

/-- The deployment's apply delay (never read on these paths; part of the
settings value the community governs). -/
def applyDelay : Int := 60_000

/-- The community's fee rate in basis points: 5%, the `fee_cap.test.ak` rate. -/
def feeRateBps : Int := 500

/-! ## The context's pieces -/

/-- A `VerificationKey` credential: `Constr 0 [B hash]`. -/
def vkCredential (h : ByteString) : Credential := .PubKeyCredential h

/-- A `Script` credential: `Constr 1 [B hash]`. -/
def scriptCredential (h : ByteString) : Credential := .ScriptCredential h

/-- An address with the given payment credential and no stake credential. -/
def address (c : Credential) : Address :=
  { addressCredential := c, addressStakingCredential := none }

/-- `from_script(h)`: the address the wallet and the beneficiary outputs use. -/
def scriptAddress (h : ByteString) : Address := address (scriptCredential h)

/-- The output reference of the UTxO at index `index`. -/
def ref (index : Int) : TxOutRef := { txOutRefId := txId, txOutRefIdx := index }

/-- `qty` ada as a `Value` entry. The ada policy id is `""`, which sorts first in
canonical ascending-byte order. -/
def ada (qty : Int) : Data × Data := (Data.B "", Data.Map [(Data.B "", Data.I qty)])

/-! ## Values -/

/-- Ada only. -/
def adaValue (qty : Int) : Value := [ada qty]

/-- Exactly `qty` of the replayed asset, no ada. -/
def usdcxValue (qty : Int) : Value :=
  [(Data.B usdcxPolicy, Data.Map [(Data.B usdcxName, Data.I qty)])]

/-- The wallet's own one-shot NFT entry. -/
def walletTokens : Data × Data :=
  (Data.B walletPolicy, Data.Map [(Data.B walletTokenName, Data.I 1)])

/-- The wallet's value: `qty` ada plus the identifying NFT. `""` <
`"wallet_policy…"` in canonical byte order, so ada is listed first. -/
def walletAdaValue (qty : Int) : Value := [ada qty, walletTokens]

/-- The wallet's value with a treasury position too: `adaQty` ada and `usdcxQty`
of the replayed asset plus the NFT, keys in canonical ascending-byte order
(`""` < `"usdcx_policy…"` < `"wallet_policy…"`). -/
def walletMultiValue (adaQty usdcxQty : Int) : Value :=
  [ ada adaQty
  , (Data.B usdcxPolicy, Data.Map [(Data.B usdcxName, Data.I usdcxQty)])
  , walletTokens ]

/-! ## The wallet's UTxOs and datum -/

/-- `WalletDatum { spenders, depositors }` as `Data`: this script's own mutable
`Data` under `ownData` in `spenders`, an empty `depositors` map. -/
def walletDatumData (ownData : Data) : Data :=
  Data.Constr 0 [Data.Map [(Data.B feeCapHash, ownData)], Data.Map []]

/-- The canonical stateless marker: `Data` `0`, which
`withdrawal.stateless_data_valid` and `withdrawal.register_check` both demand of
this script's own entry. -/
def canonicalOwnData : Data := Data.I 0

/-- The wallet datum a *registered, unchanged* delegated spender requires. -/
def canonicalWalletDatum : Data := walletDatumData canonicalOwnData

/-- The unit tests' wallet datum: both maps empty. The compiled handler
**refuses** it - this script must be listed in `spenders`. -/
def emptyWalletDatum : Data := Data.Constr 0 [Data.Map [], Data.Map []]

/-- A wallet UTxO at the wallet's own script address: `walletTokens`'s NFT
identifies it, `datum` is its inline `WalletDatum`. -/
def walletOutput (value : Value) (datum : OutputDatum) : TxOut :=
  { txOutAddress := scriptAddress walletPolicy
    txOutValue := value
    txOutDatum := datum
    txOutReferenceScript := none }

/-- The wallet continuation: the same address with the value moved and the
canonical datum restored. -/
def walletContinuation (value : Value) : TxOut :=
  walletOutput value (.OutputDatum canonicalWalletDatum)

/-- A spent wallet UTxO carrying `value` and the canonical datum, at index 0. -/
def walletInput (value : Value) : TxInInfo :=
  { txInInfoOutRef := ref 0
    txInInfoResolved :=
      { txOutAddress := scriptAddress walletPolicy
        txOutValue := value
        txOutDatum := .OutputDatum canonicalWalletDatum
        txOutReferenceScript := none } }

/-! ## The payees -/

/-- An output paying `value` to the community's beneficiary - a *script*
credential, as `received` filters by. -/
def beneficiaryOutput (value : Value) : TxOut :=
  { txOutAddress := scriptAddress beneficiaryHash
    txOutValue := value
    txOutDatum := .NoOutputDatum
    txOutReferenceScript := none }

/-- An output paying `value` to a third party's **key** address: an ordinary
outflow, not the community's fee. -/
def thirdPartyOutput (value : Value) : TxOut :=
  { txOutAddress := address (vkCredential thirdPartyHash)
    txOutValue := value
    txOutDatum := .NoOutputDatum
    txOutReferenceScript := none }

/-! ## The settings UTxO (a reference input) -/

/-- `FeeTerms { beneficiary, rate_bps }` as `Data`: the beneficiary is a `Script`
credential and the rate is `rateBps`. -/
def feeTermsData (rateBps : Int) : Data :=
  Data.Constr 0 [Data.Constr 1 [Data.B beneficiaryHash], Data.I rateBps]

/-- `TreasurySettings { apply_delay, fee }` as `Data`. -/
def treasurySettingsData (rateBps : Int) : Data :=
  Data.Constr 0 [Data.I applyDelay, feeTermsData rateBps]

/-- `SettingsDatum { current, next, next_apply }` as `Data`, with the pending
slots `None` (`Constr 1 []`). `fee_terms` casts `current`. -/
def settingsDatumData (rateBps : Int) : Data :=
  Data.Constr 0 [treasurySettingsData rateBps, Data.Constr 1 [], Data.Constr 1 []]

/-- The settings UTxO as a **reference** input: at the instance's own script
address, carrying its one-shot NFT and an inline `SettingsDatum` whose `current`
is the community's policy at `rateBps`. -/
def settingsRefInput (rateBps : Int) : TxInInfo :=
  { txInInfoOutRef := ref 99
    txInInfoResolved :=
      { txOutAddress := scriptAddress settingsPolicy
        txOutValue :=
          [ada 2_000_000, (Data.B settingsPolicy, Data.Map [(Data.B settingsTokenName, Data.I 1)])]
        txOutDatum := .OutputDatum (settingsDatumData rateBps)
        txOutReferenceScript := none } }

/-! ## Redeemers and certificates -/

/-- The withdraw-0's own redeemer: `()`. The handlers' `_redeemer` is `Data` and
never read. -/
def unitRedeemer : Redeemer := Data.Constr 0 []

/-- `RegisterCredential { credential: Script(h), deposit: Never }` via the ledger
API's `TxCertRegStaking`: `Constr 0 [Script(h), Constr 1 []]`. The `Never`
deposit encodes as `Constr 1 []`, so this is byte-for-byte what the Aiken
compiler produces for that certificate. -/
def registerCertificate (h : ByteString) : TxCert :=
  TxCert.TxCertRegStaking (scriptCredential h) none

/-- `UnregisterCredential { credential: Script(h), refund: Never }`:
`Constr 1 [Script(h), Constr 1 []]`. -/
def unregisterCertificate (h : ByteString) : TxCert :=
  TxCert.TxCertUnRegStaking (scriptCredential h) none

/-- `UpdateDelegateRepresentative { delegate_representative }` = `Constr 5 [...]`:
neither a registration nor an unregistration, so `reference_publish`'s `when`
falls to `_ -> fail`. -/
def updateDelegationCertificate : TxCert := TxCert.TxCertUpdateDRep (scriptCredential otherHash)

/-! ## The transactions under test -/

/-- Aiken's `interval.everything`: `Interval { lower_bound: -inf (inclusive),
upper_bound: +inf (inclusive) }` (`IntervalBoundType` is
`NegativeInfinity | Finite | PositiveInfinity`). Never read on these paths. -/
def everythingRange : Data :=
  Data.Constr 0
    [ Data.Constr 0 [Data.Constr 0 [], Data.Constr 1 []]
    , Data.Constr 0 [Data.Constr 2 [], Data.Constr 1 []] ]

/-- The withdraw transaction's `TxInfo`: the wallet UTxO `walletIn` spent, the
settings reference input at `rateBps`, the continuation `walletOut` and `outs`
written, and the withdraw-0 that runs this script. Everything else is empty
(`TxInfo`'s option-valued fields are the prelude's `None`, `Constr 1 []`). -/
def withdrawTxInfo (walletIn walletOut : Value) (rateBps : Int) (outs : List TxOut) : TxInfo :=
  { txInfoInputs := [walletInput walletIn]
    txInfoReferenceInputs := [settingsRefInput rateBps]
    txInfoOutputs := walletContinuation walletOut :: outs
    txInfoFee := 0
    txInfoMint := []
    txInfoTxCerts := []
    txInfoWdrl := [(scriptCredential feeCapHash, 0)]
    txInfoValidRange := everythingRange
    txInfoSignatories := []
    txInfoRedeemers := []
    txInfoData := []
    txInfoId := txId
    txInfoVotes := []
    txInfoProposalProcedures := []
    txInfoCurrentTreasuryAmount := Data.Constr 1 []
    txInfoTreasuryDonation := Data.Constr 1 [] }

/-- A publish transaction's `TxInfo`: `inputs` spent, `outputs` written, and the
witnessed `certificate` among the transaction's certificates. -/
def publishTxInfo (inputs : List TxInInfo) (outputs : List TxOut) (certificate : TxCert) : TxInfo :=
  { txInfoInputs := inputs
    txInfoReferenceInputs := []
    txInfoOutputs := outputs
    txInfoFee := 0
    txInfoMint := []
    txInfoTxCerts := [certificate]
    txInfoWdrl := [(scriptCredential feeCapHash, 0)]
    txInfoValidRange := everythingRange
    txInfoSignatories := []
    txInfoRedeemers := []
    txInfoData := []
    txInfoId := txId
    txInfoVotes := []
    txInfoProposalProcedures := []
    txInfoCurrentTreasuryAmount := Data.Constr 1 []
    txInfoTreasuryDonation := Data.Constr 1 [] }

/-! ## The contexts under test -/

/-- A context whose script info is the withdraw-0's own reward credential: the
purpose the `withdraw` handler answers. -/
def rewardingCtx (txInfo : TxInfo) : ScriptContext :=
  { scriptContextTxInfo := txInfo
    scriptContextRedeemer := unitRedeemer
    scriptContextScriptInfo := .RewardingScript (scriptCredential feeCapHash) }

/-- A context whose script info is the certificate purpose (Aiken's
`Publishing`): the purpose the `publish` handler answers. `at = 0` locates the
witnessed certificate in `txInfoTxCerts` (never read by this body). -/
def publishingCtx (txInfo : TxInfo) (certificate : TxCert) : ScriptContext :=
  { scriptContextTxInfo := txInfo
    scriptContextRedeemer := unitRedeemer
    scriptContextScriptInfo := .CertifyingScript 0 certificate }

/-- The accepted spend: the wallet moves 200 ada to 100 ada and pays the
community's beneficiary 1 ada, at 5% - 1 <= 5. -/
def adaFeeWithinRateCtx : ScriptContext :=
  rewardingCtx
    (withdrawTxInfo (walletAdaValue 200_000_000) (walletAdaValue 100_000_000) feeRateBps
      [beneficiaryOutput (adaValue 1_000_000)])

/-- The same spend paying the beneficiary nothing: a zero fee is always within
the cap, however large the outflow. -/
def noFeeCtx : ScriptContext :=
  rewardingCtx
    (withdrawTxInfo (walletAdaValue 200_000_000) (walletAdaValue 100_000_000) feeRateBps
      [])

/-- The same wallet movement where the over-cap 6 ada goes to a *third party*
and the beneficiary still receives only 1 ada: the cap bounds the beneficiary's
receipt, not every payment. -/
def thirdPartyPaymentCtx : ScriptContext :=
  rewardingCtx
    (withdrawTxInfo (walletAdaValue 200_000_000) (walletAdaValue 100_000_000) feeRateBps
      [thirdPartyOutput (adaValue 6_000_000), beneficiaryOutput (adaValue 1_000_000)])

/-- A token fee exactly at the rate boundary: 1_000 USDCx out, 10 USDCx to the
beneficiary, 1% - `10 * 10_000 == 100 * 1_000`. -/
def tokenFeeAtRateCtx : ScriptContext :=
  rewardingCtx
    (withdrawTxInfo (walletMultiValue 100_000_000 2_000) (walletMultiValue 100_000_000 1_000) 100
      [beneficiaryOutput (usdcxValue 10)])

/-- The same spend with a 6 ada fee: `6 > 5`. -/
def adaFeeOverRateCtx : ScriptContext :=
  rewardingCtx
    (withdrawTxInfo (walletAdaValue 200_000_000) (walletAdaValue 100_000_000) feeRateBps
      [beneficiaryOutput (adaValue 6_000_000)])

/-- The same token spend one over the boundary: 11 USDCx of a 1_000 USDCx
outflow at 1%. -/
def tokenFeeOverRateCtx : ScriptContext :=
  rewardingCtx
    (withdrawTxInfo (walletMultiValue 100_000_000 2_000) (walletMultiValue 100_000_000 1_000) 100
      [beneficiaryOutput (usdcxValue 11)])

/-- The wallet's ada is unchanged (200 ada in, 200 ada out) while the beneficiary
is paid 1 ada: the ada budget is zero. -/
def noMovementCtx : ScriptContext :=
  rewardingCtx
    (withdrawTxInfo (walletAdaValue 200_000_000) (walletAdaValue 200_000_000) feeRateBps
      [beneficiaryOutput (adaValue 1_000_000)])

/-- A zero rate rejects any fee: `1 * 10_000 > 0`. -/
def zeroRateCtx : ScriptContext :=
  rewardingCtx
    (withdrawTxInfo (walletAdaValue 200_000_000) (walletAdaValue 100_000_000) 0
      [beneficiaryOutput (adaValue 1)])

/-- A rate above `max_fee_bps = 5_000` is unusable: `params_valid` returns
`False`, so no fee at all is chargeable. -/
def unusableRateCtx : ScriptContext :=
  rewardingCtx
    (withdrawTxInfo (walletAdaValue 200_000_000) (walletAdaValue 100_000_000) 10_001
      [beneficiaryOutput (adaValue 1_000_000)])

/-- Ada moves but the token does not: a 1 USDCx fee has a zero USDCx budget
whatever the rate. -/
def tokenWithoutMovementCtx : ScriptContext :=
  rewardingCtx
    (withdrawTxInfo (walletMultiValue 200_000_000 1_000) (walletMultiValue 100_000_000 1_000) 10_000
      [beneficiaryOutput (usdcxValue 1)])

/-- The same spend with the settings UTxO missing from the reference inputs:
`get_settings_datum` finds no source of truth and fails. -/
def missingSettingsRefCtx : ScriptContext :=
  rewardingCtx
    { withdrawTxInfo (walletAdaValue 200_000_000) (walletAdaValue 100_000_000) feeRateBps
        [beneficiaryOutput (adaValue 1_000_000)] with
      txInfoReferenceInputs := [] }

/-- The same spend whose wallet output datum does not list this script (the unit
tests' empty `WalletDatum`): the stateless-unchanged reader finds no own `Data`. -/
def walletWithoutOwnEntryCtx : ScriptContext :=
  rewardingCtx
    { withdrawTxInfo (walletAdaValue 200_000_000) (walletAdaValue 100_000_000) feeRateBps
        [beneficiaryOutput (adaValue 1_000_000)] with
      txInfoOutputs :=
        [walletOutput (walletAdaValue 100_000_000) (.OutputDatum emptyWalletDatum),
         beneficiaryOutput (adaValue 1_000_000)] }

/-- The accepted registration: this script's own `Data` is the canonical `0` in
the wallet output's `spenders` map. -/
def registerCtx : ScriptContext :=
  publishingCtx
    (publishTxInfo []
      [walletOutput (walletAdaValue 2_000_000) (.OutputDatum canonicalWalletDatum)]
      (registerCertificate feeCapHash))
    (registerCertificate feeCapHash)

/-- The same registration whose own `Data` is `1`, not the canonical `0`. -/
def registerNoncanonicalCtx : ScriptContext :=
  publishingCtx
    (publishTxInfo []
      [walletOutput (walletAdaValue 2_000_000) (.OutputDatum (walletDatumData (Data.I 1)))]
      (registerCertificate feeCapHash))
    (registerCertificate feeCapHash)

/-- The same registration whose wallet output datum does not list this script. -/
def registerMissingOwnEntryCtx : ScriptContext :=
  publishingCtx
    (publishTxInfo []
      [walletOutput (walletAdaValue 2_000_000) (.OutputDatum emptyWalletDatum)]
      (registerCertificate feeCapHash))
    (registerCertificate feeCapHash)

/-- An unregistration while the script is still listed in the wallet: the wallet
input and output datums both carry `own_hash`, so `own_removed` is `False`, and
nothing in the transaction re-registers it, so `script_reregistered` is `False`
too. -/
def unregisterWhileListedCtx : ScriptContext :=
  publishingCtx
    (publishTxInfo
      [walletInput (walletAdaValue 2_000_000)]
      [walletOutput (walletAdaValue 2_000_000) (.OutputDatum canonicalWalletDatum)]
      (unregisterCertificate feeCapHash))
    (unregisterCertificate feeCapHash)

/-- A certificate that is neither a registration nor an unregistration: the
`when` falls through to `fail`. -/
def otherCertificateCtx : ScriptContext :=
  publishingCtx
    (publishTxInfo []
      [walletOutput (walletAdaValue 2_000_000) (.OutputDatum canonicalWalletDatum)]
      updateDelegationCertificate)
    updateDelegationCertificate

/-- The accepted spend invoked under the **spend** purpose instead: the wallet
UTxO's own spend. The wrapper's `else(_) { fail }` refuses it. -/
def spendPurposeCtx : ScriptContext :=
  { adaFeeWithinRateCtx with
    scriptContextScriptInfo := .SpendingScript (ref 0) (some canonicalWalletDatum) }

/-- The accepted spend invoked under the **mint** purpose instead. The wrapper
refuses it. -/
def mintPurposeCtx : ScriptContext :=
  { adaFeeWithinRateCtx with scriptContextScriptInfo := .MintingScript walletPolicy }

/-! ## Running the compiled handler -/

/-- Run the compiled handler on `ctx`, applying the validator's four parameters
as `Data` (`wallet`, `wallet_token_name`, `settings_policy`,
`settings_token_name`), then the `ScriptContext`. -/
def runWith (wallet : Credential) (walletName settings : ByteString)
    (settingsName : ByteString) (ctx : ScriptContext) :=
  cekExecuteProgram withdrawValidator
    [toTerm wallet, toTerm walletName, toTerm settings, toTerm settingsName, toTerm ctx] 5000000

/-- The handler run with the validator's nominal parameters. -/
def run (ctx : ScriptContext) :=
  runWith (scriptCredential walletPolicy) walletTokenName settingsPolicy settingsTokenName ctx

/-- The compiled validator **accepts** `ctx` (halts with unit), under a chosen
`wallet` parameter. -/
def acceptsWith (wallet : Credential) (ctx : ScriptContext) : Prop :=
  runWith wallet walletTokenName settingsPolicy settingsTokenName ctx = .Halt (.VCon Const.Unit)

/-- The compiled validator **accepts** `ctx` (halts with unit). -/
def accepts (ctx : ScriptContext) : Prop := run ctx = .Halt (.VCon Const.Unit)

/-- The compiled validator **rejects** `ctx`. -/
def rejects (ctx : ScriptContext) : Prop := ¬ accepts ctx

/-- The compiled validator **rejects** `ctx` under a chosen `wallet` parameter. -/
def rejectsWith (wallet : Credential) (ctx : ScriptContext) : Prop := ¬ acceptsWith wallet ctx

/-! ## Theorems -/

/-- **Completeness (withdraw).** A spend moving 100 ada of the wallet's 200 ada
and paying the community's beneficiary 1 ada at 500 bps is accepted: the fee is
within the governed rate of what the treasury moved. -/
theorem ada_fee_within_rate_accepts : accepts adaFeeWithinRateCtx := by
  blaster

/-- **Completeness (withdraw).** The same spend paying nothing is accepted: a
zero fee is always within the cap. -/
theorem no_fee_accepts : accepts noFeeCtx := by
  blaster

/-- **Completeness (withdraw).** A spend whose *third-party* payment is over the
cap while the community's beneficiary receives only 1 ada is accepted: the cap
bounds the named beneficiary's receipt, not every output. -/
theorem a_fee_to_a_third_party_does_not_count_accepts : accepts thirdPartyPaymentCtx := by
  blaster

/-- **Completeness (withdraw).** A token fee exactly at the rate boundary is
accepted: the bound is `amount * 10_000 <= rate_bps * moved`, exact integer
arithmetic, so `10 * 10_000 == 100 * 1_000` passes. -/
theorem token_fee_at_the_rate_boundary_accepts : accepts tokenFeeAtRateCtx := by
  blaster

/-- **Robustness (withdraw).** The same spend with a 6 ada fee is rejected:
`6 * 10_000 > 500 * 100`, one over the 5% cap of the 100 ada outflow. -/
theorem ada_fee_over_rate_rejected : rejects adaFeeOverRateCtx := by
  blaster

/-- **Robustness (withdraw).** The token spend one over the boundary (11 USDCx of
a 1_000 USDCx outflow at 1%) is rejected. -/
theorem token_fee_over_rate_rejected : rejects tokenFeeOverRateCtx := by
  blaster

/-- **Robustness (withdraw).** A fee with no wallet movement is rejected: the
ada budget is `max(0, 0) = 0`. -/
theorem no_movement_no_fee_rejected : rejects noMovementCtx := by
  blaster

/-- **Robustness (withdraw).** Any fee under a zero rate is rejected: the
community may legitimately set `0` bps, and then nothing is chargeable. -/
theorem zero_rate_rejects_any_fee_rejected : rejects zeroRateCtx := by
  blaster

/-- **Robustness (withdraw).** A rate above `max_fee_bps` is rejected by
`params_valid` before any amount is examined: an absurd rate is refused rather
than honoured. -/
theorem unusable_rate_rejected : rejects unusableRateCtx := by
  blaster

/-- **Robustness (withdraw).** A token fee whose token did not move is rejected:
`outflow` of that asset is zero, so its budget is zero at any rate. -/
theorem a_token_fee_needs_that_token_to_move_rejected : rejects tokenWithoutMovementCtx := by
  blaster

/-- **Robustness (withdraw).** The same spend with no settings reference input is
rejected: `get_settings_datum` finds no UTxO holding the settings NFT, so there
is no source for the beneficiary or the rate. -/
theorem missing_settings_reference_rejected : rejects missingSettingsRefCtx := by
  blaster

/-- **Robustness (withdraw).** The same spend with the `wallet` parameter set to
a **key** credential is rejected: the wallet's UTxOs can only be located by
`sum_at_credential` (and the datum readers), which `expect` a `Script`
credential. The parameter must name a script. -/
theorem key_wallet_credential_rejected : rejectsWith (vkCredential walletPolicy) adaFeeWithinRateCtx := by
  blaster

/-- **Robustness (withdraw).** The same spend whose wallet output datum does not
list this script is rejected: the stateless-unchanged reader `expect`s its own
entry in the wallet's `spenders` map. This is the half of the compiled handler
the unit tests do not reach. -/
theorem wallet_output_without_own_entry_rejected : rejects walletWithoutOwnEntryCtx := by
  blaster

/-- **Completeness (publish).** Registering this script in the wallet's
`spenders` map with the canonical `Data` `0` is accepted: the script is
stateless, exactly as its doc comment states. -/
theorem publish_register_accepts : accepts registerCtx := by
  blaster

/-- **Robustness (publish).** The same registration whose own `Data` is `1` is
rejected: `stateless_data_valid` demands the raw `Data` `0`. -/
theorem publish_register_with_noncanonical_data_rejected : rejects registerNoncanonicalCtx := by
  blaster

/-- **Robustness (publish).** The same registration whose wallet output carries
no entry for this script is rejected: the registration reads its own `Data` out
of the wallet datum and fails when it is absent. -/
theorem publish_register_missing_own_entry_rejected : rejects registerMissingOwnEntryCtx := by
  blaster

/-- **Robustness (publish).** Unregistering this script while both the wallet
input and output still list it is rejected: it is not leaving the wallet, and
nothing re-registers it, so the handler refuses. A spender cannot be
unregistered out of band. -/
theorem publish_unregister_while_listed_rejected : rejects unregisterWhileListedCtx := by
  blaster

/-- **Robustness (publish).** A certificate that is neither a registration nor an
unregistration is rejected by `reference_publish`'s `when`: `_ -> fail`. -/
theorem publish_of_another_certificate_rejected : rejects otherCertificateCtx := by
  blaster

/-- **Robustness (the wrapper).** The accepted spend invoked under the **spend**
purpose is rejected: the script answers only the `withdraw` and `publish`
purposes, so the spend purpose takes `else(_) { fail }`. The context differs from
`ada_fee_within_rate_accepts` in exactly `scriptContextScriptInfo`. -/
theorem spend_purpose_rejected : rejects spendPurposeCtx := by
  blaster

/-- **Robustness (the wrapper).** The accepted spend invoked under the **mint**
purpose is rejected by the same dispatch. The context differs from
`ada_fee_within_rate_accepts` in exactly `scriptContextScriptInfo`. -/
theorem mint_purpose_rejected : rejects mintPurposeCtx := by
  blaster

end Formal.Treasury.FeeCap.Datum
