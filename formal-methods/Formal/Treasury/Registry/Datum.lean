/-
Treasury registry settings - the registry datum policy, proved on the compiled
`mint` handler, plus the `Close` refusal proved on the compiled `spend` handler.

Properties about the compiled handlers of
`on-chain/validators/treasury_registry_settings.ak`, the upgradeability
registry's settings instance. The instance is a five-parameter multivalidator
(`seed_utxo`, `propose_auth`, `apply_auth`, `apply_delay`,
`settings_token_name`) whose `mint` handler is

    and { treasury/registry_settings.validate_deployment(apply_delay),
          reference.reference_mint(..., validate_datum) }

and whose `spend` handler delegates to
`treasury/registry_settings.validate_spend`. So each compiled handler has six
top-level lambdas -

    \seed_utxo -> \propose_auth -> \apply_auth -> \apply_delay ->
    \settings_token_name -> \ctx

- and the five parameters are applied as `Data`. Note the arity: five parameters
plus the context, where `Formal/Treasury/Settings/Datum.lean` applies four.
The handlers' own redeemer, datum and `own_ref` are read out of `ctx`
(`scriptContextRedeemer`, `scriptContextScriptInfo`), not passed as CEK
arguments.

## The predicate: the library's own decoder, plus our key check

`validate_datum` (`on-chain/lib/treasury/registry_settings.ak`) is

    list.all(dict.keys(registry.decode_registry(data)), fn(key) { length(key) == 28 })

so the registry's shape is *not* restated here: it is the same
`registry.decode_registry` every forwarder reads the map with
(`contracts_library/upgradeability/registry.ak`), which casts the value with
`expect` to `Pairs<ScriptHash, ScriptHash>` and then
`dict.from_ascending_pairs_with(entries, fn(delegate) { length(delegate) == 28 })`.
That decoder is the half that **fails the transaction** rather than returning
`False`, on

  * a value that is not a map of pairs at all (`I(0)`),
  * keys that are not in strictly ascending byte order,
  * duplicate keys (the second of a pair is not strictly greater), and
  * a delegate value that is not 28 bytes.

Our own half - the `list.all` over the keys - is the half that returns `False`,
and it is what refuses a *short key*: a lookup is by `own_hash`, so a key that is
not a 28-byte hash can never resolve, and admitting one only invites a registry
padded with entries nothing can reach. (The decoder already enforces 28-byte
*values*.) As the fork's own comment says, the decoded map is *used*, never
merely bound: Aiken optimises an unused binding away, and a predicate that bound
and discarded the map would compile to one that checks nothing at all.

## The deployment floor is the validator body, not the predicate

`validate_deployment(apply_delay) = apply_delay >= min_apply_delay = 60_000` is
checked in the `mint` handler's body, *not* by `validate_datum`: the registry's
`current` is a bare map with nowhere to carry a delay, so the timelock is a
compile-time parameter and launch is the only moment it can be checked at all.
There is no analogue of this in the settings proof, whose delay lives in the
datum and is therefore bounded by the predicate at mint *and* at every apply.
The `sub_floor_deployment_rejects` fixture differs from the accepted twin in
exactly that one parameter, so its rejection can only come from the body.

## `Close` is refused by code

`validate_spend` is `when redeemer is { Close -> fail, _ -> reference_spend(...) }`,
so a `Close` on a registry instance is refused by the fork's own handler, not
only by whatever `apply_auth` happens to be wired to it. The settings proof loads
only the `mint` handler, so this is the first theorem to cover a spend path;
without it, "`Close` is refused" rested on the unit test alone.

## Fixture

The mint fixture mirrors the library's `settings.test.ak` mint fixture and the
one in `Formal/Treasury/Settings/Datum.lean`: every association map lists its
keys in the ledger's canonical ascending-byte order (Aiken's `dict.get_or_else`
early-exits once the key under the cursor is `>=` the searched key, so an
out-of-order map silently resolves lookups to the default and the theorems
become vacuous). `Value` and `Pairs` are Plutus association maps (`Data.Map`),
not lists of pairs; the registry value is a `Map` from a 28-byte key to a
28-byte value, exactly as `map_data([...])` builds it in the unit tests.

> [!IMPORTANT]
> The prelude's `Option` wire encoding is `None = Constr 1 []`,
> `Some(x) = Constr 0 [x]` (NOT `None = 0`), the same order as the
> `CardanoLedgerApi` `IsData (Option a)` instance used here.

- Completeness: a well-formed registry (a map, one entry, 28-byte key and
  value, ascending) at the floor delay is accepted at launch; and on the spend
  path a valid `Propose` on the same registry UTxO is accepted.
- Robustness:   the same launch with a datum the decoder refuses (a non-map,
  unsorted keys, duplicate keys, a short delegate value), with a short *key*
  (our half), or with a sub-floor `apply_delay` (the body) is rejected; and a
  `Close` spend is rejected by the spend handler.

All statements are about these *concrete* contexts, not a universally quantified
rule; Blaster discharges them by symbolically executing the CEK machine on the
compiled bytecode. Each rejection twin is built by the same `mkCtx` as the
accepted one, differing in exactly the one field under test, so its rejection
can only come from that check.
-/
import Blaster
import PlutusCore.UPLC
import CardanoLedgerApi.V3
import CardanoLedgerApi.V1.Time
import Formal.Common
import Formal.Treasury.Registry.Script

namespace Formal.Treasury.Registry.Datum

open PlutusCore.UPLC.Term (Program Const)
open PlutusCore.ByteString (ByteString)
open PlutusCore.Data (Data)
open CardanoLedgerApi.IsData.Class (IsData toTerm)
open CardanoLedgerApi.V3
  (Address Credential OutputDatum Redeemer ScriptContext ScriptInfo TxId TxInInfo
   TxOut TxOutRef TxInfo Value)
open Formal.Treasury.Registry.Script (mintValidator spendValidator)
open PlutusCore.UPLC.CekMachine (cekExecuteProgram)

/-! ## The validator's parameters and the fixture's constants -/

/-- The transaction id of the one-shot seed UTxO (`seed_utxo`, part 1). -/
def seedTxId : ByteString := "seed_tx_id_32_bytes_long!!!!!!!!"

/-- The output index of the seed UTxO (`seed_utxo`, part 2). -/
def seedIndex : Int := 0

/-- The validator's own policy id (`own_policy`, read by the mint handler out of
`scriptContextScriptInfo = MintingScript own_policy`). -/
def ownPolicy : ByteString := "own_policy_28_bytes_long!!!!"

/-- The settings-NFT asset name (`settings_token_name`). -/
def settingsTokenName : ByteString := "treasury_settings"

/-- The `apply_auth` parameter: the credential that authorizes launch (and the
`Apply` path). A `VerificationKey` credential, satisfied by a signature. -/
def applyAuthHash : ByteString := "apply_auth_vk_hash_28_bytes!"

/-- The `propose_auth` parameter (never read on the mint path). -/
def proposeAuthHash : ByteString := "propose_auth_hash_28_bytes!!"

/-- The seed UTxO's address hash (its datum and value are never read). -/
def seedAddressHash : ByteString := "seed_addr_28_bytes_long!!!!!"

/-- The pending transaction's id (`txInfoId`; never read on this path). -/
def txId : ByteString := "tx_id_placeholder_32_bytes!!!!!!"

/-- The redeemer's `out_ix`: the registry output is the first output. -/
def outIx : Int := 0

/-- `treasury/registry_settings.min_apply_delay`: 1 minute, in milliseconds. -/
def minApplyDelay : Int := 60_000

/-- The deployment's declared timelock: at the floor. -/
def applyDelay : Int := 60_000

/-- A registry key: the `own_hash` of a protocol validator (28 bytes). -/
def adapterHash : ByteString := "adapter_hash_28_bytes_long!!"

/-- The delegate registered for `adapterHash` (28 bytes). -/
def delegateHash : ByteString := "delegate_hash_28_bytes_long!"

/-- A second 28-byte script hash, used as a duplicate's value. -/
def otherHash : ByteString := "other_key_28_bytes_long!!!!!"

/-- A key that is *not* a 28-byte hash (18 bytes): our half of the predicate
must refuse it. -/
def shortKey : ByteString := "short_key_28_bytes"

/-- A delegate that is *not* a 28-byte hash (14 bytes): the library decoder
must refuse it. -/
def shortDelegate : ByteString := "delegate_short"

/-! ## The registry values under test -/

/-- One registry entry as `Data`: `(B own_hash, B delegate_hash)`. -/
def entry (key value : ByteString) : Data × Data := (Data.B key, Data.B value)

/-- A registry as `Data`: a Plutus `Map` from script hash to script hash. -/
def registry (entries : List (Data × Data)) : Data := Data.Map entries

/-- The well-formed registry: one entry, 28-byte key and value, ascending. -/
def goodRegistry : Data := registry [entry adapterHash delegateHash]

/-- The same entry with the keys of a two-entry map in *descending* byte order
(`delegate_hash…` > `adapter_hash…`). -/
def unsortedRegistry : Data :=
  registry [entry delegateHash delegateHash, entry adapterHash delegateHash]

/-- The same key twice: not strictly ascending, so the decoder refuses it. -/
def duplicateRegistry : Data :=
  registry [entry adapterHash delegateHash, entry adapterHash otherHash]

/-- A 14-byte delegate under a well-formed key: the decoder's `expect` on the
value fails. -/
def shortDelegateRegistry : Data := registry [entry adapterHash shortDelegate]

/-- An 18-byte *key* under a well-formed delegate: the decoder admits it and our
`list.all` returns `False`. -/
def shortKeyRegistry : Data := registry [entry shortKey delegateHash]

/-- Not a map at all: `I(0)`, which the decoder's cast fails on. -/
def nonMapRegistry : Data := Data.I 0

/-! ## The context's pieces -/

/-- A `VerificationKey` credential: `Constr 0 [B hash]`. -/
def vkCredential (h : ByteString) : Credential := .PubKeyCredential h

/-- A `Script` credential: `Constr 1 [B hash]`. -/
def scriptCredential (h : ByteString) : Credential := .ScriptCredential h

/-- The seed UTxO reference (`OutputReference` = `Constr 0 [B txid, I index]`). -/
def seedOutRef : TxOutRef := { txOutRefId := seedTxId, txOutRefIdx := seedIndex }

/-- `MintRedeemer.Mint { out_ix }` = `Constr 0 [I out_ix]`. -/
def mintRedeemer : Redeemer := Data.Constr 0 [Data.I outIx]

/-- `SpendRedeemer.Close` = `Constr 2 []` (`Propose`/`Apply` are
`Constr 0/1 [I out_ix]`). -/
def closeRedeemer : Redeemer := Data.Constr 2 []

/-- `SettingsDatum { current, next, next_apply }` as `Data`, in the library's
launch shape: the pending slots are `None` (`Constr 1 []`). `current` is the
registry map itself, which is the value the predicate runs on. -/
def settingsDatumData (current : Data) : Data :=
  Data.Constr 0 [current, Data.Constr 1 [], Data.Constr 1 []]

/-- `qty` ada as a `Value` entry. The ada policy id is `""`, which sorts first
in canonical ascending-byte key order. -/
def ada (qty : Int) : Data × Data :=
  (Data.B "", Data.Map [(Data.B "", Data.I qty)])

/-- The registry UTxO's value: the settings NFT (exactly 1) plus ada.
`has_nft_strict` tolerates ada and rejects every other asset. -/
def registryValue : Value :=
  [ ada 2_000_000
  , (Data.B ownPolicy, Data.Map [(Data.B settingsTokenName, Data.I 1)]) ]

/-- The settings output's address: payment credential `Script(own_policy)`, no
stake credential. -/
def settingsAddress : Address :=
  { addressCredential := scriptCredential ownPolicy
    addressStakingCredential := none }

/-- The registry output at `out_ix`: the validator's own address, the NFT value,
an inline `SettingsDatum`, and no reference script. The predicate runs on this
inline datum's `current` field. -/
def settingsOutput (current : Data) : TxOut :=
  { txOutAddress := settingsAddress
    txOutValue := registryValue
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
`NegativeInfinity | Finite | PositiveInfinity`). Never read on the mint path. -/
def everythingRange : Data :=
  Data.Constr 0
    [ Data.Constr 0 [Data.Constr 0 [], Data.Constr 1 []]
    , Data.Constr 0 [Data.Constr 2 [], Data.Constr 1 []] ]

/-- The launch transaction's `TxInfo`: the seed input spent, the registry output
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

/-- A launch context whose settings datum carries the given registry as
`current` (same address, value, seed and signatory; no pending change). The
redeemer is `Mint { out_ix }` and the script info is `MintingScript own_policy`;
the transaction spends the seed UTxO at `out_ix = 0` and mints the settings NFT
into the output there. The deployment's `apply_delay` is a *parameter*, so it is
not part of the context. -/
def mkCtx (current : Data) : ScriptContext :=
  { scriptContextTxInfo := baseTxInfo current
    scriptContextRedeemer := mintRedeemer
    scriptContextScriptInfo := .MintingScript ownPolicy }

/-- Run the compiled `mint` handler on `ctx`, applying the validator's five
parameters as `Data`: `seed_utxo`, `propose_auth`, `apply_auth`, `apply_delay`,
`settings_token_name`, then the `ScriptContext`. -/
def runWith (delay : Int) (ctx : ScriptContext) :=
  cekExecuteProgram mintValidator
    [ toTerm seedOutRef, toTerm (vkCredential proposeAuthHash)
    , toTerm (vkCredential applyAuthHash), toTerm (Data.I delay)
    , toTerm settingsTokenName, toTerm ctx ]
    5000000

/-- The handler run with the deployment's nominal (floor) delay. -/
def run (ctx : ScriptContext) := runWith applyDelay ctx

/-- The compiled validator **accepts** `ctx` (halts with unit). -/
def accepts (ctx : ScriptContext) : Prop := run ctx = .Halt (.VCon Const.Unit)

/-- The compiled validator **rejects** `ctx`. -/
def rejects (ctx : ScriptContext) : Prop := ¬ accepts ctx

/-- The compiled validator run with a deployment delay other than the nominal
one **rejects** `ctx`. -/
def rejectsWith (delay : Int) (ctx : ScriptContext) : Prop :=
  ¬ (runWith delay ctx = .Halt (.VCon Const.Unit))

/-! ## The spend path's pieces -/

/-- The registry UTxO's own reference: the spend handler's `own_ref`, read out of
`scriptContextScriptInfo = SpendingScript`. -/
def ownRef : TxOutRef := { txOutRefId := txId, txOutRefIdx := 0 }

/-- The registry UTxO: the validator's own address, the NFT value, an inline
`SettingsDatum` carrying the well-formed registry. -/
def ownInput : TxInInfo :=
  { txInInfoOutRef := ownRef
    txInInfoResolved :=
      { txOutAddress := settingsAddress
        txOutValue := registryValue
        txOutDatum := .OutputDatum (settingsDatumData goodRegistry)
        txOutReferenceScript := none } }

/-- The spend transaction's `TxInfo`: the registry UTxO spent, the settings NFT
burned (`-1`), and `apply_auth`'s hash among the signatories. -/
def closeTxInfo : TxInfo :=
  { txInfoInputs := [ownInput]
    txInfoReferenceInputs := []
    txInfoOutputs := []
    txInfoFee := 0
    txInfoMint :=
      [(Data.B ownPolicy, Data.Map [(Data.B settingsTokenName, Data.I (-1))])]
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

/-- A spend context with the given redeemer: the transaction spends the registry
UTxO at `own_ref` and the handler's own datum is the well-formed registry, read
out of the `SpendingScript` info. -/
def spendCtxWith (txInfo : TxInfo) (redeemer : Redeemer) : ScriptContext :=
  { scriptContextTxInfo := txInfo
    scriptContextRedeemer := redeemer
    scriptContextScriptInfo :=
      .SpendingScript ownRef (some (settingsDatumData goodRegistry)) }

/-- Run the compiled `spend` handler on `ctx`, applying the validator's five
parameters as `Data`, then the `ScriptContext`. -/
def spendRunWith (delay : Int) (ctx : ScriptContext) :=
  cekExecuteProgram spendValidator
    [ toTerm seedOutRef, toTerm (vkCredential proposeAuthHash)
    , toTerm (vkCredential applyAuthHash), toTerm (Data.I delay)
    , toTerm settingsTokenName, toTerm ctx ]
    5000000

/-- The spend handler run with the deployment's nominal (floor) delay. -/
def spendRun (ctx : ScriptContext) := spendRunWith applyDelay ctx

/-- The compiled spend handler **accepts** `ctx` (halts with unit). -/
def spendAccepts (ctx : ScriptContext) : Prop :=
  spendRun ctx = .Halt (.VCon Const.Unit)

/-- The compiled spend handler **rejects** `ctx`. -/
def spendRejects (ctx : ScriptContext) : Prop := ¬ spendAccepts ctx

/-! ## The `Propose` twin's pieces

`Close` is refused by a *branch*, so its rejection theorem needs a context the
same handler would otherwise accept: a malformed context is rejected by every
theorem, which is how a suite of rejections can be vacuous. The twin below is a
`Propose` on the same registry UTxO, and it is the library's own
`validate_propose` context: a finite upper bound, a continuation output at
`out_ix` with the same address and a non-decreasing value, the input's `current`
unchanged, `next` a *different* well-formed registry, and
`next_apply >= upper + apply_delay`. -/

/-- `SpendRedeemer.Propose { out_ix }` = `Constr 0 [I out_ix]`. -/
def proposeRedeemer : Redeemer := Data.Constr 0 [Data.I outIx]

/-- The proposed registry: the same one entry with the delegate repointed, so it
is well-formed, differs from `current`, and passes `validate_datum`. -/
def proposedRegistry : Data := registry [entry adapterHash otherHash]

/-- The proposal's validity range upper bound (ms). -/
def proposalUpper : Int := 2_000_000

/-- The proposal's validity range lower bound (ms); `Propose` reads only the
upper bound. -/
def proposalLower : Int := 1_000_000

/-- `next_apply` of the proposed datum: exactly `upper + apply_delay`, the
earliest instant `validate_propose` admits. -/
def nextApply : Int := proposalUpper + applyDelay

/-- The continuation datum: `SettingsDatum { current = the registry,
next = Some(the proposed registry), next_apply = Some(upper + delay) }`. -/
def proposedDatum : Data :=
  Data.Constr 0
    [ goodRegistry, Data.Constr 0 [proposedRegistry]
    , Data.Constr 0 [Data.I nextApply] ]

/-- The continuation output: the validator's own address, a non-decreasing
value, an inline `SettingsDatum`, no reference script. -/
def proposalOutput : TxOut :=
  { txOutAddress := settingsAddress
    txOutValue := registryValue
    txOutDatum := .OutputDatum proposedDatum
    txOutReferenceScript := none }

/-- The proposal transaction's `TxInfo`: the registry UTxO spent, the
continuation output created, `propose_auth`'s hash among the signatories, and a
finite validity range anchored at `proposalUpper`. Nothing is minted. -/
def proposeTxInfo : TxInfo :=
  { txInfoInputs := [ownInput]
    txInfoReferenceInputs := []
    txInfoOutputs := [proposalOutput]
    txInfoFee := 0
    txInfoMint := []
    txInfoTxCerts := []
    txInfoWdrl := []
    txInfoValidRange :=
      IsData.toData (CardanoLedgerApi.V1.Time.between proposalLower proposalUpper)
    txInfoSignatories := [proposeAuthHash]
    txInfoRedeemers := []
    txInfoData := []
    txInfoId := txId
    txInfoVotes := []
    txInfoProposalProcedures := []
    txInfoCurrentTreasuryAmount := Data.Constr 1 []
    txInfoTreasuryDonation := Data.Constr 1 [] }

/-! ## The contexts under test -/

/-- A `Close`: the registry UTxO spent, the NFT burned and `apply_auth`'s hash
among the signatories - a context the library's own `validate_close` would
accept (the input is at `Script(own_hash)` and exactly one token under it is
burned), so a rejection here is the fork's `Close -> fail` and nothing else. -/
def closeCtx : ScriptContext := spendCtxWith closeTxInfo closeRedeemer

/-- The `Propose` twin: the same registry UTxO, the same handler, the same
deployment - a valid proposal that must be accepted. -/
def proposeCtx : ScriptContext := spendCtxWith proposeTxInfo proposeRedeemer

/-! ## Theorems -/

/-- **Completeness.** A well-formed registry - a map, one entry, 28-byte key and
value, ascending - at the floor delay is accepted at launch: the deployment
floor, the library's decoder and our key check all pass, and the launch runs to
a unit halt. -/
theorem well_formed_registry_accepts : accepts (mkCtx goodRegistry) := by
  blaster

/-- **Robustness.** `I(0)` instead of a map is rejected: the decoder casts with
`expect`, so a non-map fails the transaction rather than returning `False`. -/
theorem non_map_datum_rejects : rejects (mkCtx nonMapRegistry) := by
  blaster

/-- **Robustness.** Two entries whose keys descend (`delegate_hash…` before
`adapter_hash…`) are rejected: `from_ascending_pairs_with` requires strictly
ascending keys so decoding is one linear pass. -/
theorem unsorted_keys_reject : rejects (mkCtx unsortedRegistry) := by
  blaster

/-- **Robustness.** The same key twice is rejected: the second entry is not
strictly greater than the first, which is also what rules out ambiguous
duplicate entries. -/
theorem duplicate_keys_reject : rejects (mkCtx duplicateRegistry) := by
  blaster

/-- **Robustness.** A 14-byte delegate under a well-formed key is rejected: a
lookup returns the delegate as a script hash, so a value that is not 28 bytes
fails the decoder's predicate. -/
theorem short_delegate_value_rejects : rejects (mkCtx shortDelegateRegistry) := by
  blaster

/-- **Robustness.** An 18-byte *key* is rejected - and this one is *our* half of
the predicate, not the decoder's: `registry.decode_registry` admits the map and
`list.all(dict.keys(...), key.length == 28)` returns `False`. A key that is not
a 28-byte hash can never resolve, so a lookup would never find it. -/
theorem short_key_rejects : rejects (mkCtx shortKeyRegistry) := by
  blaster

/-- **Robustness.** The same well-formed launch with `apply_delay = 60_000 - 1`
is rejected by `validate_deployment` - the *validator body*, not the datum
predicate, which never sees the delay: a registry's `current` is a bare map with
nowhere to carry it. The fixture is otherwise the accepted one, so the rejection
can only come from the deployment floor. -/
theorem sub_floor_deployment_rejects :
    rejectsWith (minApplyDelay - 1) (mkCtx goodRegistry) := by
  blaster

/-- **Completeness (spend path).** A valid proposal is accepted: the registry
UTxO is spent at `own_ref`, the continuation output carries the repointed map,
`next_apply = upper + apply_delay`, and `propose_auth` signed. This is the
spend-path twin that keeps `close_rejected` from being vacuous - a context every
branch rejects would prove nothing about `Close`. -/
theorem propose_accepts : spendAccepts proposeCtx := by
  blaster

/-- **Robustness.** A `Close` spend is rejected: the fork's `validate_spend`
refuses it outright (`Close -> fail`) rather than delegating to the library's
`validate_close`, so a registry can never be bricked by burning its one-shot
NFT. This is the settings proof's missing half - it loads only `mint` - and the
refusal is in code, not merely in the credential `apply_auth` happens to name:
`closeCtx` is a context the library's own `validate_close` would accept. -/
theorem close_rejected : spendRejects closeCtx := by
  blaster

end Formal.Treasury.Registry.Datum
