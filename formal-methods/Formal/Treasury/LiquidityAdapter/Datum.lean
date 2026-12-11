/-
Treasury liquidity adapter - the forced forwarder, proved on the compiled `else`
handler.

Properties about the compiled handler of
`on-chain/validators/treasury_liquidity_adapter.ak`. The validator declares no
per-purpose handler, so its whole program is

    else(ctx: ScriptContext) {
      validate_forward(settings_policy, settings_token_name, ctx.info, ctx.transaction)
    }

and `aiken build -u` dumps exactly one program for it
(`artifacts/…else.uplc`, the single purpose it declares), with two parameters
plus the context -

    \settings_policy -> \settings_token_name -> \ctx

(lambda count confirmed by decoding `Scripts/treasury_liquidity_adapter_else.flat`).
There is therefore no wrapper *dispatch* to prove, unlike every other module in
this tree: the ledger runs this one program for **every** purpose, and the body
decides by mapping the `ScriptInfo` to the adapter's own hash.

## The predicate

    validate_forward(settings_policy, settings_token_name, info, self) =
      delegate_invoked(self, settings_policy, settings_token_name,
                       own_hash(self, info))

    own_hash(self, info)        -- the "own hash" the registry is keyed by
      Spending { output, .. }   -> Script(own_script_hash(self.inputs, output))
      Minting(policy_id)        -> Script(policy_id)
      Withdrawing(credential)   -> credential
      Publishing { certificate, .. } -> Script(certificate_credential(certificate))
      Voting(voter)             -> Script(voter_credential(voter))
      _                         -> fail          -- Proposing

    delegate_invoked(self, sp, st, own_hash) =
      let registry = decode_registry(get_settings_datum(self, sp, st).current)
      expect Some(delegate) = lookup(registry, own_hash)
      pairs.has_key(self.withdrawals, Script(delegate))

`get_settings_datum` finds the settings UTxO by its NFT **among the reference
inputs** and requires an inline `SettingsDatum`; `decode_registry` casts
`current` to a `Pairs<ScriptHash, ScriptHash>` and fails unless it is a Plutus
association map of strictly ascending 28-byte keys to 28-byte values;
`own_script_hash` resolves the `Spending` purpose's reference against the
transaction's inputs and requires a **script** payment credential.

## What is proved here

* **Completeness.** A registered delegate's withdraw-0 is enough to admit the
  adapter - under the **spend** purpose (`registered_delegate_runs_accepts`,
  mirroring the library's `adapter_forwards_when_the_registered_delegate_runs`
  and `the_forwarder_admits_a_spend…even_if_that_delegate_validates_nothing`:
  no output, no mint, no signature and no redeemer is inspected), and equally
  under the **mint**, **withdraw**, **certificate** and **vote** purposes
  (`minting_purpose_accepts`, `rewarding_purpose_accepts`,
  `publishing_purpose_accepts`, `voting_purpose_accepts`) - the same program,
  moved only in `scriptContextScriptInfo`. That *is* the forced-forwarding
  claim: the adapter answers every purpose it can be invoked for.
* **Repointing.** `repointing_the_registry_accepts` and
  `repointed_registry_rejects_the_previous_delegate` pin that the delegate is
  looked up under the adapter's own hash each time: changing the registry
  changes which script must run, and no treasury UTxO is touched.
* **The registry is the only door.** `unregistered_own_hash_rejected` (no entry
  for the adapter's hash: the transaction *fails*, it does not return `False`),
  `delegate_not_running_rejected` (the registered delegate's withdraw-0 is
  absent), `another_script_running_rejected` (some other script's withdraw-0 is
  present instead).
* **The registry read.** `missing_registry_reference_rejected`,
  `non_inline_settings_datum_rejected`, `malformed_registry_rejected`,
  `short_delegate_rejected` (a value that is not a 28-byte script hash) and
  `decoy_registry_does_not_govern_accepts` /
  `decoy_registrys_delegate_rejected`: the instance read is the one the
  *parameters* name, keyed by its NFT; a second settings instance under another
  policy that also maps the adapter neither admits nor blocks a use.
* **The self-registration hazard** the validator header warns about:
  `self_registration_admits_its_own_withdrawal_accepts` (registering the
  adapter for *itself* means the withdrawal that is the adapter running
  satisfies its own check - no independent script validates anything) and
  `self_registration_does_not_admit_another_script_rejected` (a different
  script's withdrawal is not accepted in its place).
* **What fails.** `proposing_purpose_rejected` (the `own_hash` `when` has no
  `Proposing` arm), `key_voter_rejected` and
  `key_rewarding_credential_rejected` (a purpose whose witness credential is a
  key or pool rather than a script).

## Fixture

Mirrors `on-chain/lib/treasury/adapter.test.ak`: `adapter_hash`,
`delegate_hash`, `other_delegate`, one settings instance under
`settings_policy` with the NFT `settings` and one decoy under `decoy_policy`.
Every association map lists its keys in ascending-byte order (Aiken's
`dict.get`/`pairs.has_key` early-exit once the key under the cursor is `>=` the
searched key, so an out-of-order map silently resolves lookups to the default
and the theorems become vacuous); the single-entry registries below are
trivially sorted, and the one two-entry withdrawal map of
`rewarding_purpose_accepts` is written adapter-first (`adapter…` < `delegate…`).
The settings reference input, the adapter's own UTxO and the certificate
purpose's `TxCert` are encoded exactly as the ledger does - the certificate as
`CardanoLedgerApi.V3.TxCert.TxCertRegStaking credential none`, whose
`Constr 0 [credential, Constr 1 []]` is byte-for-byte Aiken's
`RegisterCredential { credential, deposit: Never }`.
-/
import Blaster
import PlutusCore.UPLC
import CardanoLedgerApi.V3
import Formal.Common
import Formal.Treasury.LiquidityAdapter.Script
namespace Formal.Treasury.LiquidityAdapter.Datum
open PlutusCore.UPLC.Term (Const)
open PlutusCore.ByteString (ByteString)
open PlutusCore.Data (Data)
open CardanoLedgerApi.IsData.Class (IsData toTerm)
open CardanoLedgerApi.V3
  (Address Credential OutputDatum ProposalProcedure Redeemer ScriptContext
   ScriptInfo TxCert TxId TxInInfo TxOut TxOutRef TxInfo Value Voter Withdrawals)
open Formal.Treasury.LiquidityAdapter.Script (elseValidator)
open PlutusCore.UPLC.CekMachine (cekExecuteProgram)

/-! ## The validator's parameters and the fixture's constants -/

/-- The adapter's own script hash: both a minting policy id and, as a reward
credential, the withdraw-0 script the forwarded uses run. -/
def adapterHash : ByteString := "adapter_hash_28_bytes_long!!"
/-- The delegate registered for the adapter: the script whose withdraw-0 admits
every forwarded use. Exactly 28 bytes, the length `decode_registry` requires of
a registry value. -/
def delegateHash : ByteString := "delegate_hash_28_bytes_long!"
/-- A second script, registered for the adapter after a repointing, and
registered for another key in the unregistered-own-hash fixture. -/
def otherDelegate : ByteString := "other_delegate_hash_28_bytes"
/-- `settings_policy`: the policy minting the settings NFT and pinning the
registry instance the adapter reads. -/
def settingsPolicy : ByteString := "settings_policy_28_bytes_ok!"
/-- `settings_token_name`: the settings NFT's asset name. -/
def settingsTokenName : ByteString := "settings"
/-- A decoy settings instance's policy: another settings UTxO that also maps the
adapter, which the parameters do not name. -/
def decoyPolicy : ByteString := "decoy_policy_28_bytes_long!!"
/-- A stake pool's key hash: a `Voter` whose credential is a key, not a script. -/
def poolHash : ByteString := "stake_pool_hash_28_bytes_ok!"
/-- The pending transaction's id (`txInfoId`; never read on this path). -/
def txId : ByteString := "tx_id_placeholder_32_bytes!!!!!!"

/-! ## Credentials, addresses, values and output references -/

/-- A `VerificationKey` credential: `Constr 0 [B hash]`. -/
def vkCredential (h : ByteString) : Credential := .PubKeyCredential h
/-- A `Script` credential: `Constr 1 [B hash]`. -/
def scriptCredential (h : ByteString) : Credential := .ScriptCredential h
/-- An address with the given payment credential and no stake credential. -/
def address (c : Credential) : Address :=
  { addressCredential := c, addressStakingCredential := none }
/-- `from_script(h)`: the address of a UTxO locked by script `h`. -/
def scriptAddress (h : ByteString) : Address := address (scriptCredential h)
/-- The output reference of the UTxO at index `index`. -/
def ref (index : Int) : TxOutRef := { txOutRefId := txId, txOutRefIdx := index }
/-- The `(policy, name) -> quantity` entry for ada: policy and name `#""`. -/
def ada (qty : Int) : Data × Data := (Data.B "", Data.Map [(Data.B "", Data.I qty)])
/-- A value holding only ada. -/
def adaOnly (qty : Int) : Value := [ada qty]
/-- A settings UTxO's value: ada plus `qty` of one token, exactly what
`has_nft_strict` accepts. -/
def adaAndToken (policy name : ByteString) (qty : Int) : Value :=
  [ada 2_000_000, (Data.B policy, Data.Map [(Data.B name, Data.I qty)])]

/-! ## The registry, the settings read and the adapter's own UTxO -/

/-- A registry: a Plutus `Map` from a validator's own hash to its registered
delegate's hash. `decode_registry` requires strictly ascending keys and
28-byte values. -/
def registryOf (entries : List (Data × Data)) : Data := Data.Map entries
/-- `SettingsDatum { current, next: None, next_apply: None }` as `Data`
(`Constr 0 [current, Constr 1 [], Constr 1 []]`): the registry is the opaque
`current` value. -/
def settingsDatumOf (registry : Data) : Data :=
  Data.Constr 0 [registry, Data.Constr 1 [], Data.Constr 1 []]
/-- A settings UTxO as a **reference input**: at `from_script(policy)`, holding
only ada plus the settings NFT (so `has_nft_strict` matches), with an inline
`SettingsDatum` whose `current` is `registry`. -/
def settingsRefInput (policy : ByteString) (index : Int) (registry : Data) : TxInInfo :=
  { txInInfoOutRef := ref index
    txInInfoResolved :=
      { txOutAddress := scriptAddress policy
        txOutValue := adaAndToken policy settingsTokenName 1
        txOutDatum := .OutputDatum (settingsDatumOf registry)
        txOutReferenceScript := none } }
/-- The settings instance the parameters name, mapping the adapter to
`delegate_hash`. -/
def settingsRef : TxInInfo :=
  settingsRefInput settingsPolicy 99 (registryOf [(Data.B adapterHash, Data.B delegateHash)])
/-- The decoy instance: another policy's settings UTxO mapping the adapter to a
delegate its parameters never name. -/
def decoyRef : TxInInfo :=
  settingsRefInput decoyPolicy 98 (registryOf [(Data.B adapterHash, Data.B otherDelegate)])
/-- The adapter's own UTxO, spent under the `Spending` purpose: `own_script_hash`
reads the address of the input the purpose's reference names. -/
def adapterInput : TxInInfo :=
  { txInInfoOutRef := ref 0
    txInInfoResolved :=
      { txOutAddress := scriptAddress adapterHash
        txOutValue := adaOnly 2_000_000
        txOutDatum := .OutputDatum (Data.I 0)
        txOutReferenceScript := none } }

/-! ## Redeemers, certificates and the transactions under test -/

/-- The adapter's redeemer: `()`. The `else` arm receives `Data` and never
reads it (`validate_forward` takes no redeemer; it reads `ctx.info` and
`ctx.transaction`). -/
def unitRedeemer : Redeemer := Data.Constr 0 []
/-- `RegisterCredential { credential: Script(h), deposit: Never }`:
`Constr 0 [Script(h), Constr 1 []]`. -/
def registerCertificate (h : ByteString) : TxCert :=
  TxCert.TxCertRegStaking (scriptCredential h) none
/-- A `Proposing` purpose's payload: `ProposalProcedure { deposit,
return_addr, InfoAction }`. The `own_hash` `when` has no `Proposing` arm, so
nothing reads it - it only has to be a `ProposalProcedure`. -/
def proposal : ProposalProcedure :=
  { ppDeposit := 1_000_000
    ppReturnAddr := scriptCredential adapterHash
    ppGovernanceAction := Data.Constr 6 [] }
/-- Aiken's `interval.everything`: `Interval { lower_bound: -inf (inclusive),
upper_bound: +inf (exclusive) }`. `txInfoValidRange`; never read on this path. -/
def everythingRange : Data :=
  Data.Constr 0
    [Data.Constr 0 [Data.Constr 0 [], Data.Constr 1 []],
     Data.Constr 0 [Data.Constr 2 [], Data.Constr 1 []]]
/-- The forwarded use: the adapter's own UTxO spent, the settings instance as a
reference input, and the registered delegate's withdraw-0 present. Nothing is
written, minted or signed - `validate_forward` reads no item kind and no
redeemer, which is exactly the library's documented caveat. -/
def forwardTxInfo : TxInfo :=
  { txInfoInputs := [adapterInput]
    txInfoReferenceInputs := [settingsRef]
    txInfoOutputs := []
    txInfoFee := 0
    txInfoMint := []
    txInfoTxCerts := []
    txInfoWdrl := [(scriptCredential delegateHash, 0)]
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

/-- A context with a chosen `ScriptInfo`: the purpose is the only thing that
decides which "own hash" the registry is keyed by. -/
def adapterCtx (txInfo : TxInfo) (info : ScriptInfo) : ScriptContext :=
  { scriptContextTxInfo := txInfo
    scriptContextRedeemer := unitRedeemer
    scriptContextScriptInfo := info }

/-- The **spend** purpose: the adapter's own UTxO, the purpose the library's
`adapter.test.ak` exercises. -/
def spendPurposeCtx : ScriptContext := adapterCtx forwardTxInfo (.SpendingScript (ref 0) none)
/-- The **mint** purpose: the adapter's own policy id running. -/
def mintPurposeCtx : ScriptContext := adapterCtx forwardTxInfo (.MintingScript adapterHash)
/-- The **withdraw** purpose: the adapter's own reward credential, whose
withdrawal is also in the transaction's withdrawal map - the ledger runs this
program for the reward account it is the credential of. -/
def withdrawPurposeCtx : ScriptContext :=
  adapterCtx
    { forwardTxInfo with
      txInfoWdrl :=
        [(scriptCredential adapterHash, 0), (scriptCredential delegateHash, 0)] }
    (.RewardingScript (scriptCredential adapterHash))
/-- The **certificate** purpose (Aiken's `Publishing`): a certificate
registering the adapter's own reward credential. The witnessed certificate is
in `txInfoTxCerts`, at the index the script info names. -/
def publishPurposeCtx : ScriptContext :=
  adapterCtx
    { forwardTxInfo with txInfoTxCerts := [registerCertificate adapterHash] }
    (.CertifyingScript 0 (registerCertificate adapterHash))
/-- The **vote** purpose: a governance vote by a committee credential that is
the adapter's own hash. (`txInfoVotes` is left empty: `own_hash`'s `Voting` arm
reads only the purpose's voter, and no check on this path touches the vote
map.) -/
def votePurposeCtx : ScriptContext :=
  adapterCtx forwardTxInfo (.VotingScript (.CommitteeVoter (scriptCredential adapterHash)))
/-- The **propose** purpose: the one purpose `own_hash` cannot answer, since
its `when` has no `Proposing` arm. -/
def proposePurposeCtx : ScriptContext :=
  adapterCtx forwardTxInfo (.ProposingScript 0 proposal)
/-- The **vote** purpose with a stake pool's key credential: a witness that is
not a script. -/
def keyVoterCtx : ScriptContext :=
  adapterCtx forwardTxInfo (.VotingScript (.StakePoolVoter poolHash))
/-- The **withdraw** purpose with a key credential: a reward account that is not
a script. -/
def keyRewardingCtx : ScriptContext :=
  adapterCtx
    { forwardTxInfo with txInfoWdrl := [(vkCredential poolHash, 0)] }
    (.RewardingScript (vkCredential poolHash))
/-- The repointed transaction: the registry now maps the adapter to
`other_delegate`, and `other_delegate`'s withdrawal is what runs. -/
def repointedTxInfo : TxInfo :=
  { forwardTxInfo with
    txInfoReferenceInputs :=
      [settingsRefInput settingsPolicy 99 (registryOf [(Data.B adapterHash, Data.B otherDelegate)])]
    txInfoWdrl := [(scriptCredential otherDelegate, 0)] }
/-- The repointed registry: the delegate must be looked up again under the
adapter's own hash, so the repointed delegate admits the use. -/
def repointedCtx : ScriptContext :=
  adapterCtx repointedTxInfo (.SpendingScript (ref 0) none)
/-- The registry has **no entry** for the adapter's own hash: `lookup` fails, so
the transaction fails rather than returning `False` (there is no delegate to
admit it). -/
def unregisteredOwnHashCtx : ScriptContext :=
  adapterCtx
    { forwardTxInfo with
      txInfoReferenceInputs :=
        [settingsRefInput settingsPolicy 99 (registryOf [(Data.B otherDelegate, Data.B delegateHash)])] }
    (.SpendingScript (ref 0) none)
/-- The registered delegate does **not** run: no withdrawal at all. -/
def delegateNotRunningCtx : ScriptContext :=
  adapterCtx { forwardTxInfo with txInfoWdrl := [] } (.SpendingScript (ref 0) none)
/-- Another script runs instead: the registered delegate's withdrawal is
absent. -/
def anotherScriptCtx : ScriptContext :=
  adapterCtx
    { forwardTxInfo with txInfoWdrl := [(scriptCredential otherDelegate, 0)] }
    (.SpendingScript (ref 0) none)
/-- The repointed registry with the *previous* delegate's withdrawal: the
registry decides which script must run, so the old delegate no longer admits a
use. -/
def repointedOldDelegateCtx : ScriptContext :=
  adapterCtx
    { repointedTxInfo with txInfoWdrl := [(scriptCredential delegateHash, 0)] }
    (.SpendingScript (ref 0) none)
/-- No reference input at all: the settings instance is unreachable. -/
def noRegistryCtx : ScriptContext :=
  adapterCtx { forwardTxInfo with txInfoReferenceInputs := [] } (.SpendingScript (ref 0) none)
/-- The settings reference input carries a **datum hash** instead of an inline
datum. -/
def nonInlineSettingsCtx : ScriptContext :=
  adapterCtx
    { forwardTxInfo with
      txInfoReferenceInputs :=
        [{ settingsRef with
           txInInfoResolved :=
             { settingsRef.txInInfoResolved with
               txOutDatum := .OutputDatumHash "settings_datum_hash" } }] }
    (.SpendingScript (ref 0) none)
/-- `current` is **not** registry-shaped: an integer, where `decode_registry`
casts to a `Pairs<ScriptHash, ScriptHash>`. -/
def malformedRegistryCtx : ScriptContext :=
  adapterCtx
    { forwardTxInfo with
      txInfoReferenceInputs := [settingsRefInput settingsPolicy 99 (Data.I 0)] }
    (.SpendingScript (ref 0) none)
/-- The registered delegate's hash is **not 28 bytes long**: `decode_registry`'s
predicate rejects it. -/
def shortDelegateCtx : ScriptContext :=
  adapterCtx
    { forwardTxInfo with
      txInfoReferenceInputs :=
        [settingsRefInput settingsPolicy 99 (registryOf [(Data.B adapterHash, Data.B "short")])] }
    (.SpendingScript (ref 0) none)
/-- The decoy instance is listed **first**, before the instance the parameters
name: the read must key on the parameter policy rather than take the first
settings-shaped reference input. -/
def decoyFirstCtx : ScriptContext :=
  adapterCtx
    { forwardTxInfo with txInfoReferenceInputs := [decoyRef, settingsRef] }
    (.SpendingScript (ref 0) none)
/-- The same decoy-first inputs, but with the **decoy's** delegate running. -/
def decoyDelegateCtx : ScriptContext :=
  adapterCtx
    { forwardTxInfo with
      txInfoReferenceInputs := [decoyRef, settingsRef]
      txInfoWdrl := [(scriptCredential otherDelegate, 0)] }
    (.SpendingScript (ref 0) none)
/-- The adapter registered **for itself**, with its own withdrawal present: the
configuration the validator header says never to deploy. -/
def selfRegisteredCtx : ScriptContext :=
  adapterCtx
    { forwardTxInfo with
      txInfoReferenceInputs :=
        [settingsRefInput settingsPolicy 99 (registryOf [(Data.B adapterHash, Data.B adapterHash)])]
      txInfoWdrl := [(scriptCredential adapterHash, 0)] }
    (.SpendingScript (ref 0) none)
/-- Registered for itself, with **another** script's withdrawal: not admitted. -/
def selfRegisteredOtherScriptCtx : ScriptContext :=
  { selfRegisteredCtx with
    scriptContextTxInfo :=
      { forwardTxInfo with
        txInfoReferenceInputs :=
          [settingsRefInput settingsPolicy 99 (registryOf [(Data.B adapterHash, Data.B adapterHash)])]
        txInfoWdrl := [(scriptCredential delegateHash, 0)] } }

/-! ## Running the compiled handler -/

/-- Run the compiled handler on `ctx`, applying the validator's two parameters
as `Data` (`settings_policy`, `settings_token_name`), then the `ScriptContext`. -/
def runWith (settings : ByteString) (settingsName : ByteString) (ctx : ScriptContext) :=
  cekExecuteProgram elseValidator [toTerm settings, toTerm settingsName, toTerm ctx] 5000000

/-- The handler run with the validator's nominal parameters. -/
def run (ctx : ScriptContext) := runWith settingsPolicy settingsTokenName ctx

/-- The compiled validator **accepts** `ctx` (halts with unit). -/
def accepts (ctx : ScriptContext) : Prop := run ctx = .Halt (.VCon Const.Unit)

/-- The compiled validator **rejects** `ctx`. -/
def rejects (ctx : ScriptContext) : Prop := ¬ accepts ctx

/-! ## Theorems -/

/-- **Completeness (forced forwarding).** A spend of the adapter's own UTxO is
admitted when the delegate registered for the adapter runs as a withdrawal -
and on *nothing* else: no continuation output, no mint, no signature, no
redeemer and a zero withdrawal. That is the library's documented caveat, and
why registering a delegate is a governance act. -/
theorem registered_delegate_runs_accepts : accepts spendPurposeCtx := by
  blaster

/-- **Repointing.** The registry now maps the adapter to `other_delegate`, whose
withdrawal is present: the repointed delegate admits the use. -/
theorem repointing_the_registry_accepts : accepts repointedCtx := by
  blaster

/-- **Robustness.** With the repointed registry, the *previous* delegate's
withdrawal no longer admits a use: the delegate is looked up under the
adapter's own hash against the current registry. -/
theorem repointed_registry_rejects_the_previous_delegate : rejects repointedOldDelegateCtx := by
  blaster

/-- **Robustness.** A registry with no entry for the adapter's own hash fails
the transaction - it never returns `False`, because an unregistered validator
has no delegate to admit it. -/
theorem unregistered_own_hash_rejected : rejects unregisteredOwnHashCtx := by
  blaster

/-- **Robustness.** The registered delegate does not run: no withdrawal at all.
The predicate's entire content is the delegate's presence. -/
theorem delegate_not_running_rejected : rejects delegateNotRunningCtx := by
  blaster

/-- **Robustness.** Another script runs instead of the registered delegate. -/
theorem another_script_running_rejected : rejects anotherScriptCtx := by
  blaster

/-- **Robustness.** The settings instance is not among the reference inputs. -/
theorem missing_registry_reference_rejected : rejects noRegistryCtx := by
  blaster

/-- **Robustness.** The settings reference input has a datum hash rather than an
inline datum. -/
theorem non_inline_settings_datum_rejected : rejects nonInlineSettingsCtx := by
  blaster

/-- **Robustness.** `current` is not registry-shaped (not a Plutus map). -/
theorem malformed_registry_rejected : rejects malformedRegistryCtx := by
  blaster

/-- **Robustness.** The registered value is not a 28-byte script hash:
`decode_registry` rejects it. -/
theorem short_delegate_rejected : rejects shortDelegateCtx := by
  blaster

/-- **Completeness.** A decoy settings instance under another policy, listed
*before* the instance the parameters name, does not block the use: the read
keys on the parameter policy, not on the first settings-shaped input. -/
theorem decoy_registry_does_not_govern_accepts : accepts decoyFirstCtx := by
  blaster

/-- **Robustness.** The decoy's delegate running does not admit the use either:
a second registry instance mapping the adapter neither admits nor blocks. -/
theorem decoy_registrys_delegate_rejected : rejects decoyDelegateCtx := by
  blaster

/-- **The self-registration hazard.** With the adapter registered for *itself*,
its own withdrawal - the one that is the adapter running - satisfies its own
check: no independent script validates anything. This is why the validator
header says never to register the adapter for itself. -/
theorem self_registration_admits_its_own_withdrawal_accepts : accepts selfRegisteredCtx := by
  blaster

/-- **Robustness.** A different script's withdrawal is not accepted in place of
the self-registered adapter's own. -/
theorem self_registration_does_not_admit_another_script_rejected :
    rejects selfRegisteredOtherScriptCtx := by
  blaster

/-- **Completeness (any purpose).** The same program and the same transaction
invoked under the **mint** purpose: the adapter's own policy id is the registry
key, and the registered delegate's withdrawal admits it. -/
theorem minting_purpose_accepts : accepts mintPurposeCtx := by
  blaster

/-- **Completeness (any purpose).** Under the **withdraw** purpose the adapter's
own reward credential is the registry key; its own withdrawal is in the
transaction (as the ledger requires for the purpose to be reached) and the
registered delegate's is present. -/
theorem rewarding_purpose_accepts : accepts withdrawPurposeCtx := by
  blaster

/-- **Completeness (any purpose).** Under the **certificate** purpose the
witnessed certificate's credential is the registry key. -/
theorem publishing_purpose_accepts : accepts publishPurposeCtx := by
  blaster

/-- **Completeness (any purpose).** Under the **vote** purpose the voter's
credential is the registry key. -/
theorem voting_purpose_accepts : accepts votePurposeCtx := by
  blaster

/-- **Robustness.** A vote by a stake pool's key credential is not a script: the
`expect Script(hash) = credential` in `own_hash` fails the transaction. -/
theorem key_voter_rejected : rejects keyVoterCtx := by
  blaster

/-- **Robustness.** The same for a **withdraw** purpose whose reward credential
is a key. -/
theorem key_rewarding_credential_rejected : rejects keyRewardingCtx := by
  blaster

/-- **Robustness.** The **propose** purpose: `own_hash`'s `when` has no
`Proposing` arm, so it falls to `fail`. -/
theorem proposing_purpose_rejected : rejects proposePurposeCtx := by
  blaster

end Formal.Treasury.LiquidityAdapter.Datum
