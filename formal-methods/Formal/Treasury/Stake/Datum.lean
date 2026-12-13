/-
Treasury stake credential - the harvest rule and the registration / delegation
split, proved on the compiled `withdraw` and `publish` handlers.

Properties about the compiled handlers of `on-chain/validators/treasury_stake.ak`,
the wallet's **script stake credential**: the treasury sits at a base address
`payment = Script(treasury_payment_hash), stake = Script(this_hash)`, so this
script governs reward withdrawals (`withdraw`) and stake certificates
(`publish`). It is a *parameterized* multivalidator with four parameters
(`treasury_payment_hash`, `wallet_token_name`, `proposal_policy`,
`delegation_effect`), so each compiled handler has five top-level lambdas -

    \treasury_payment_hash -> \wallet_token_name -> \proposal_policy ->
    \delegation_effect -> \ctx

- and the four parameters are applied as `Data`. The handlers' own redeemer,
account, certificate and transaction are read out of `ctx`
(`scriptContextRedeemer`, `scriptContextScriptInfo`), not passed as CEK
arguments. Note the arity: four parameters plus the context, where
`Formal/Treasury/Registry/Datum.lean` applies five.

## The wrapper layer, which `aiken check` never reaches

`aiken build -u` dumps the whole compiled multivalidator once per declared
purpose, and for this validator
`artifacts/treasury_stake.treasury_stake.withdraw.uplc`, `...publish.uplc` and
`...else.uplc` are byte-identical. So the flat under test is the wrapper: the
`withdraw` dispatch, the `publish` dispatch and the `else(_) { fail }` arm - none
of which the Aiken tests observe (they call `treasury/stake.validate_withdrawal`
and `validate_certificate` directly). This module therefore proves **both**
handled purposes, running the accepted harvest under
`RewardingScript (Script stake_hash)` and the accepted registration under
`CertifyingScript 0 (RegisterCredential …)` (Aiken's `Publishing`), and
`spend_purpose_rejected` / `mint_purpose_rejected` reuse the accepted harvest
unchanged while moving only the script info, so a rejection there can only come
from the dispatch.

## The `withdraw` predicate: `validate_withdrawal`

The withdraw body is

    expect Script(_) = account
    validate_withdrawal(treasury_payment_hash, wallet_token_name, account, self)

and `validate_withdrawal` (`on-chain/lib/treasury/stake.ak`) requires

  * `pairs.get_first(self.withdrawals, account)` to be `Some(amount)` - the
    ledger only invokes this handler for a withdrawal that is present, and the
    `expect Some` fails the transaction otherwise (a *missing* entry, not a
    `False`);
  * `amount > 0`, so this script can never act as the generic withdraw-0 witness
    that satisfies another contract's `is_authorized`;
  * `list.any(self.outputs, is_treasury_harvest(...))`: some output is a wallet
    continuation at the treasury **base** address - payment
    `Script(treasury_payment_hash)`, stake `Some(Inline(account))` - with no
    reference script, the wallet NFT (`has_nft`: exactly `1` of
    `wallet_token_name` under `treasury_payment_hash`), `lovelace_of >= amount`,
    and an inline `WalletDatum`. That is exactly the shape
    `smart_wallet.validate_deposit` recreates and the wallet's spend path can
    later use, so a harvest can never "donate" an unspendable UTxO; and the
    funds can go nowhere else, which is why no signature or vote is needed.

## The `publish` predicate: `validate_certificate`

    when certificate is {
      RegisterCredential { credential: Script(_), .. } -> accept_registration(certificate)
      DelegateCredential { credential: Script(own_hash), delegate:
          DelegateBlockProduction { stake_pool } } -> … || False
      _ -> False
    }

`accept_registration` (`contracts_library/withdraw_zero`) is True for a
registration and `False` for everything else, so deregistration is refused for
good (the reward account can never be deregistered out from under a harvest) and
`RegisterAndDelegateCredential` - which would carry a delegation past the vote
rule - is not accepted either. The delegation arm composes
`authorized_target(proposal_policy, delegation_effect, self)` with
`stake_pool == pool` and `exactly_one_delegation(own_hash, self)`:

  * `authorized_target` requires the library's `am_i_the_winner` (exactly one
    poll, spent from `Script(proposal_policy)` with a quantity-1 token under that
    policy, closed with `EndProposal { winner: Some(delegation_effect) })`, this
    fixed effect's withdraw-0 to be present, and the poll's immutable
    `results = [delegation_effect, pool]` commitment - the only free field
    `ProposalDatum` offers, since the library's continuation check preserves only
    the NFT and the datum;
  * `exactly_one_delegation` requires the certificates touching this stake
    credential to be exactly a `DelegateCredential`: a second certificate (a
    re-delegation, a registration, a deregistration) could otherwise ride along
    and change the outcome.

The pool is never read from the certificate alone; a delegation can only target
what the poll committed.

## Fixture

The concrete contexts mirror `on-chain/lib/treasury/stake.test.ak`. Every
association map lists its keys in the ledger's canonical ascending-byte order:
Aiken's `dict.get_or_else` early-exits once the key under the cursor is `>=` the
searched key, so an out-of-order map silently resolves lookups to the default and
the theorems become vacuous. `Value` and `Pairs` are Plutus association maps
(`Data.Map`), not lists of pairs; `txInfoRedeemers` is a `Data.Map` keyed by
`ScriptPurpose`, so a `Spending` entry is `Constr 1 [Constr 0 [B txid, I index]]`.

> [!IMPORTANT]
> The prelude's `Option` wire encoding is `None = Constr 1 []`,
> `Some(x) = Constr 0 [x]` (NOT `None = 0`), the same order as the
> `CardanoLedgerApi` `IsData (Option a)` instance used here. The certificates are
> built from the ledger API's own `TxCert`, whose `IsData` instance is what the
> Aiken compiler produces: `RegisterCredential { credential, deposit: Never }` is
> `Constr 0 [credential, Constr 1 []]` (`TxCert.TxCertRegStaking cred none`),
> `UnregisterCredential` is `Constr 1 […]`, `DelegateCredential { credential,
> delegate: DelegateBlockProduction { stake_pool } }` is `Constr 2 [credential,
> Constr 0 [B pool]]` (`TxCert.TxCertDelegStaking` + `Delegatee.DelegStake`), and
> `RegisterAndDelegateCredential` is `Constr 3 […]`. `ProposalStatus.Voting` is
> `Constr 1 []`, and `EndProposal { winner: Some(h) }` is `Constr 5 [Constr 0 [B h]]`.

- Completeness (withdraw): a harvest that withdraws 1_000_000 lovelace and lands
  them in a treasury continuation holding the wallet NFT and an inline
  `WalletDatum` is accepted; so is the same harvest with an unrelated output
  alongside it.
- Robustness (withdraw): the same withdrawal paying elsewhere, paying the
  *enterprise* address (payment credential only), with a foreign datum, without
  the wallet NFT, short of the withdrawal, at zero or negative, with a reference
  script on the continuation, with no withdrawal entry, or with a *key* account
  credential is rejected; so is the accepted harvest under a different
  `wallet_token_name` parameter.
- Completeness (publish): registering this script's stake credential is accepted.
- Robustness (publish): a deregistration, a register-and-delegate, a vote
  delegation, a delegation whose poll named another winner or no winner, one
  without the effect's withdraw-0, one to a pool other than the poll's
  commitment, one whose poll puts another option first, or one with two
  certificates touching this credential is rejected.
- Robustness (the wrapper): the accepted harvest is rejected when the script is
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
import Formal.Treasury.Stake.Script

namespace Formal.Treasury.Stake.Datum

open PlutusCore.UPLC.Term (Program Const)
open PlutusCore.ByteString (ByteString)
open PlutusCore.Data (Data)
open CardanoLedgerApi.IsData.Class (IsData toTerm)
open CardanoLedgerApi.V3
  (Address Credential Delegatee DRep OutputDatum Redeemer ScriptContext ScriptInfo
   ScriptPurpose StakingCredential TxCert TxId TxInInfo TxOut TxOutRef TxInfo Value
   Withdrawals)
open Formal.Treasury.Stake.Script (withdrawValidator)
open PlutusCore.UPLC.CekMachine (cekExecuteProgram)

/-! ## The validator's parameters and the fixture's constants -/

/-- The `treasury_payment_hash` parameter: the wallet script's own hash, the
payment credential of the treasury base address the harvest must recreate, and
the policy the wallet NFT lives under (28 bytes). -/
def treasuryPaymentHash : ByteString := "treasury_payment_hash_28_bts"

/-- The `wallet_token_name` parameter: the wallet's identifying NFT. -/
def walletTokenName : ByteString := "WALLET"

/-- The `proposal_policy` parameter: the proposal validator's own hash, pinned at
compile time (28 bytes). -/
def proposalPolicy : ByteString := "proposal_policy_28_bytes!!!!"

/-- The `delegation_effect` parameter: the one fixed withdraw-0 script whose
presence authorizes a delegation (28 bytes). -/
def delegationEffect : ByteString := "delegation_effect_28_bytes!!"

/-- This stake script's own hash: the stake credential of the treasury base
address, the `account` a withdrawal runs under, and the credential a delegation
certificate must touch (28 bytes). -/
def stakeHash : ByteString := "stake_hash_28_bytes_long!!!!"

/-- Another 28-byte script hash: the winner of another poll, and a reference
script a harvest must not carry. -/
def otherEffect : ByteString := "other_effect_28_bytes_long!!!"

/-- The pool the accepted delegation poll commits: `results = [effect, poolA]`
(28 bytes). -/
def poolA : ByteString := "pool_a_28_bytes_long!!!!!!!!"

/-- A second pool, which the accepted poll does *not* commit (28 bytes). -/
def poolB : ByteString := "pool_b_28_bytes_long!!!!!!!!"

/-- A stranger's verification key hash: a key address an output may pay, but not
the treasury (28 bytes). -/
def strangerHash : ByteString := "stranger_vk_hash_28_bytes!!!"

/-- The proposal NFT's asset name: the poll's one-shot token. -/
def proposalName : ByteString := "PROP"

/-- The pending transaction's id (`txInfoId`; never read on these paths). -/
def txId : ByteString := "tx_id_placeholder_32_bytes!!!!!!"

/-! ## The context's pieces -/

/-- A `VerificationKey` credential: `Constr 0 [B hash]`. -/
def vkCredential (h : ByteString) : Credential := .PubKeyCredential h

/-- A `Script` credential: `Constr 1 [B hash]`. -/
def scriptCredential (h : ByteString) : Credential := .ScriptCredential h

/-- An address with the given payment credential and no stake credential. -/
def address (c : Credential) : Address :=
  { addressCredential := c, addressStakingCredential := none }

/-- `from_script(h)`: an enterprise script address. -/
def scriptAddress (h : ByteString) : Address := address (scriptCredential h)

/-- `from_verification_key(h)`: a key address. -/
def keyAddress (h : ByteString) : Address := address (vkCredential h)

/-- The treasury's **base** address: payment `Script(treasury_payment_hash)`,
stake `Some(Inline(Script(stake_hash)))` - the exact address the harvest rule
requires and the wallet's own spend rules recreate. -/
def treasuryAddress : Address :=
  { addressCredential := scriptCredential treasuryPaymentHash
    addressStakingCredential := some (StakingCredential.StakingHash (scriptCredential stakeHash)) }

/-- The output reference of the UTxO at input index `index`. -/
def ref (index : Int) : TxOutRef := { txOutRefId := txId, txOutRefIdx := index }

/-- `qty` ada as a `Value` entry. The ada policy id is `""`, which sorts first in
canonical ascending-byte order. -/
def ada (qty : Int) : Data × Data := (Data.B "", Data.Map [(Data.B "", Data.I qty)])

/-- The wallet's identifying NFT: exactly one `wallet_token_name` under
`treasury_payment_hash`, as `has_nft` demands. -/
def walletToken : Data × Data :=
  (Data.B treasuryPaymentHash, Data.Map [(Data.B walletTokenName, Data.I 1)])

/-- The treasury UTxO's value: `qty` ada plus the wallet NFT. `""` <
`"treasury_payment_hash…"` in canonical byte order, so ada is listed first. -/
def walletValue (qty : Int) : Value := [ada qty, walletToken]

/-- The wallet's `WalletDatum { spenders, depositors }` as `Data`: both maps
empty. The harvest only needs the datum to *decode*; the wallet's own rules
decide what may sit in the maps. -/
def walletDatum : Data := Data.Constr 0 [Data.Map [], Data.Map []]

/-! ## The harvest transaction under test -/

/-- Aiken's `interval.everything`: lower bound `-inf` inclusive, upper `+inf`
inclusive (`IntervalBoundType` is
`NegativeInfinity | Finite | PositiveInfinity`). Never read on these paths. -/
def everythingRange : Data :=
  Data.Constr 0
    [ Data.Constr 0 [Data.Constr 0 [], Data.Constr 1 []]
    , Data.Constr 0 [Data.Constr 2 [], Data.Constr 1 []] ]

/-- A transaction skeleton: `inputs` spent, `certs` witnessed, `wdrl`
withdrawn, `redeemers` recorded. Everything else is empty (`TxInfo`'s
option-valued fields are the prelude's `None`, `Constr 1 []`). -/
def baseTxInfo (inputs : List TxInInfo) (certs : List TxCert) (wdrl : Withdrawals)
    (redeemers : List (ScriptPurpose × Redeemer)) : TxInfo :=
  { txInfoInputs := inputs
    txInfoReferenceInputs := []
    txInfoOutputs := []
    txInfoFee := 0
    txInfoMint := []
    txInfoTxCerts := certs
    txInfoWdrl := wdrl
    txInfoValidRange := everythingRange
    txInfoSignatories := []
    txInfoRedeemers := redeemers
    txInfoData := []
    txInfoId := txId
    txInfoVotes := []
    txInfoProposalProcedures := []
    txInfoCurrentTreasuryAmount := Data.Constr 1 []
    txInfoTreasuryDonation := Data.Constr 1 [] }

/-- A harvest transaction: `outputs` written while `amount` is withdrawn from
`key`'s reward account. -/
def harvestTxInfo (key : Credential) (outputs : List TxOut) (amount : Int) : TxInfo :=
  { baseTxInfo [] [] [(key, amount)] [] with txInfoOutputs := outputs }

/-- The treasury continuation: the treasury base address, the wallet NFT, an
inline `WalletDatum`, no reference script. -/
def treasuryOutput (lovelace : Int) : TxOut :=
  { txOutAddress := treasuryAddress
    txOutValue := walletValue lovelace
    txOutDatum := .OutputDatum walletDatum
    txOutReferenceScript := none }

/-- The same output **without** the wallet NFT: the wallet could never spend it,
so a datum-and-address-only output is a loss disguised as a deposit. -/
def treasuryOutputWithoutNft (lovelace : Int) : TxOut :=
  { treasuryOutput lovelace with txOutValue := [ada lovelace] }

/-- The treasury output at the **enterprise** address: the payment credential
alone is not the treasury - the stake credential is part of the address the
wallet's rules recreate. -/
def enterpriseOutput (lovelace : Int) : TxOut :=
  { treasuryOutput lovelace with txOutAddress := scriptAddress treasuryPaymentHash }

/-- The treasury output with a foreign datum that does not decode as a
`WalletDatum`. -/
def foreignDatumOutput (lovelace : Int) : TxOut :=
  { treasuryOutput lovelace with txOutDatum := .OutputDatum (Data.I 42) }

/-- The treasury output carrying a reference script: the harvest shape admits
none, so the wallet's spend path can recreate it exactly. -/
def referenceScriptOutput (lovelace : Int) : TxOut :=
  { treasuryOutput lovelace with txOutReferenceScript := some otherEffect }

/-- An unrelated payout to a stranger's **key** address: an ordinary output in
the same transaction. -/
def strangerOutput (lovelace : Int) : TxOut :=
  { txOutAddress := keyAddress strangerHash
    txOutValue := [ada lovelace]
    txOutDatum := .NoOutputDatum
    txOutReferenceScript := none }

/-- A lookalike paying a stranger's key address the *treasury* value (NFT and
all): the payment nowhere near the treasury, so it is not a harvest. -/
def strangerLookalikeOutput (lovelace : Int) : TxOut :=
  { txOutAddress := keyAddress strangerHash
    txOutValue := walletValue lovelace
    txOutDatum := .OutputDatum walletDatum
    txOutReferenceScript := none }

/-! ## Redeemers and the poll -/

/-- The withdraw-0's own redeemer: `()`. The handlers' `_redeemer` is `Data` and
never read. -/
def unitRedeemer : Redeemer := Data.Constr 0 []

/-- `ProposalRedeemer.EndProposal { winner: Some(h) }` = `Constr 5 [Constr 0 [B h]]`. -/
def endProposalRedeemer (winner : ByteString) : Redeemer :=
  Data.Constr 5 [Data.Constr 0 [Data.B winner]]

/-- `ProposalRedeemer.EndProposal { winner: None }` = `Constr 5 [Constr 1 []]`. -/
def noWinnerRedeemer : Redeemer := Data.Constr 5 [Data.Constr 1 []]

/-- A `Spend` redeemer map entry for the poll's own reference. -/
def spendRedeemer (r : TxOutRef) (redeemer : Redeemer) : ScriptPurpose × Redeemer :=
  (ScriptPurpose.Spending r, redeemer)

/-- `ProposalThresholds { create, cosign, accept, vote, execute }` as `Data`. -/
def proposalThresholdsData : Data :=
  Data.Constr 0 [Data.I 1, Data.I 1, Data.I 1, Data.I 1, Data.I 1]

/-- `ProposalTimingConfig { draft_length, voting_length, tally_length }` as `Data`. -/
def proposalTimingData : Data := Data.Constr 0 [Data.I 1, Data.I 1, Data.I 1]

/-- `ProposalDatum { thresholds, timing_config, start_time, status, results }` as
`Data`, with `status = Voting` and the immutable commitment `results`. -/
def proposalDatum (results : List ByteString) : Data :=
  Data.Constr 0
    [ proposalThresholdsData
    , proposalTimingData
    , Data.I 0
    , Data.Constr 1 []
    , Data.List (results.map Data.B) ]

/-- The poll input: the proposal validator's own script address, the NFT-bearing
value, an inline `ProposalDatum` committing `results`, at index 0. -/
def proposalInput (results : List ByteString) : TxInInfo :=
  { txInInfoOutRef := ref 0
    txInInfoResolved :=
      { txOutAddress := scriptAddress proposalPolicy
        txOutValue :=
          [ada 2_000_000, (Data.B proposalPolicy, Data.Map [(Data.B proposalName, Data.I 1)])]
        txOutDatum := .OutputDatum (proposalDatum results)
        txOutReferenceScript := none } }

/-- A delegation transaction: the single poll at `results` closed with
`EndProposal { winner }`, the witnessed `certs`, and (when `effectWithdrawal`)
the fixed effect's own withdraw-0. -/
def delegationTxInfo (winner : ByteString) (results : List ByteString)
    (certs : List TxCert) (effectWithdrawal : Bool) : TxInfo :=
  baseTxInfo [proposalInput results] certs
    (if effectWithdrawal then [(scriptCredential delegationEffect, 0)] else [])
    [spendRedeemer (ref 0) (endProposalRedeemer winner)]

/-! ## Certificates -/

/-- `RegisterCredential { credential: Script(stake_hash), deposit: Never }` via
the ledger API's `TxCertRegStaking`: `Constr 0 [Script(h), Constr 1 []]`. The
`Never` deposit encodes as `Constr 1 []`, byte-for-byte what the Aiken compiler
produces. -/
def registerCertificate : TxCert :=
  TxCert.TxCertRegStaking (scriptCredential stakeHash) none

/-- `UnregisterCredential { credential: Script(stake_hash), refund: Never }`:
`Constr 1 [Script(h), Constr 1 []]`. -/
def unregisterCertificate : TxCert :=
  TxCert.TxCertUnRegStaking (scriptCredential stakeHash) none

/-- `DelegateCredential { credential: Script(stake_hash), delegate:
DelegateBlockProduction { stake_pool: pool } }`: `Constr 2 [Script(h),
Constr 0 [B pool]]`. -/
def delegationCertificate (pool : ByteString) : TxCert :=
  TxCert.TxCertDelegStaking (scriptCredential stakeHash) (Delegatee.DelegStake pool)

/-- `DelegateCredential { delegate: DelegateVote { … } }`: a vote delegation,
which the delegation arm's inner `when` refuses. -/
def voteDelegationCertificate : TxCert :=
  TxCert.TxCertDelegStaking (scriptCredential stakeHash) (Delegatee.DelegVote DRep.DRepAlwaysAbstain)

/-- `RegisterAndDelegateCredential { credential: Script(stake_hash), delegate:
DelegateBlockProduction { stake_pool: pool }, deposit }`: `Constr 3 [Script(h),
Constr 0 [B pool], I deposit]` - a combined certificate that would carry a
delegation past the vote rule. -/
def registerAndDelegateCertificate (pool : ByteString) : TxCert :=
  TxCert.TxCertRegDeleg (scriptCredential stakeHash) (Delegatee.DelegStake pool) 2_000_000

/-! ## The contexts under test -/

/-- A context whose script info is the withdraw-0 at `account`: the purpose the
`withdraw` handler answers. -/
def rewardingCtxWith (account : Credential) (txInfo : TxInfo) : ScriptContext :=
  { scriptContextTxInfo := txInfo
    scriptContextRedeemer := unitRedeemer
    scriptContextScriptInfo := .RewardingScript account }

/-- The harvest context: the withdraw-0 at this script's own stake credential. -/
def rewardingCtx (txInfo : TxInfo) : ScriptContext :=
  rewardingCtxWith (scriptCredential stakeHash) txInfo

/-- A context whose script info is the certificate purpose (Aiken's `Publishing`)
for `certificate`: the purpose the `publish` handler answers. `at = 0` locates
the witnessed certificate (never read by these bodies). -/
def publishingCtx (txInfo : TxInfo) (certificate : TxCert) : ScriptContext :=
  { scriptContextTxInfo := txInfo
    scriptContextRedeemer := unitRedeemer
    scriptContextScriptInfo := .CertifyingScript 0 certificate }

/-- The accepted harvest: 1_000_000 lovelace withdrawn from this stake
credential, landing in a treasury continuation with the NFT and the datum. -/
def harvestCtx : ScriptContext :=
  rewardingCtx (harvestTxInfo (scriptCredential stakeHash) [treasuryOutput 5_000_000] 1_000_000)

/-- The same harvest with an unrelated payout to a stranger alongside it: the
rule looks for *some* output of the harvest shape, not for the only one. -/
def harvestWithAnotherOutputCtx : ScriptContext :=
  rewardingCtx
    (harvestTxInfo (scriptCredential stakeHash)
      [strangerOutput 1_000_000, treasuryOutput 5_000_000] 1_000_000)

/-- The same withdrawal paying a stranger's key address the treasury value
instead: the address is not the treasury. -/
def harvestElsewhereCtx : ScriptContext :=
  rewardingCtx
    (harvestTxInfo (scriptCredential stakeHash) [strangerLookalikeOutput 5_000_000] 1_000_000)

/-- The same withdrawal paying the treasury *enterprise* address: the payment
credential alone is not the treasury base address. -/
def harvestToEnterpriseCtx : ScriptContext :=
  rewardingCtx (harvestTxInfo (scriptCredential stakeHash) [enterpriseOutput 5_000_000] 1_000_000)

/-- The same withdrawal whose treasury output carries a foreign datum. -/
def harvestWithForeignDatumCtx : ScriptContext :=
  rewardingCtx
    (harvestTxInfo (scriptCredential stakeHash) [foreignDatumOutput 5_000_000] 1_000_000)

/-- The same withdrawal whose treasury output lacks the wallet NFT. -/
def harvestWithoutNftCtx : ScriptContext :=
  rewardingCtx
    (harvestTxInfo (scriptCredential stakeHash) [treasuryOutputWithoutNft 5_000_000] 1_000_000)

/-- The same withdrawal whose continuation is short of what was withdrawn. -/
def harvestShortCtx : ScriptContext :=
  rewardingCtx (harvestTxInfo (scriptCredential stakeHash) [treasuryOutput 1_999_999] 2_000_000)

/-- A zero withdrawal: this script must never act as the generic withdraw-0
witness another contract's `is_authorized` looks for. -/
def zeroWithdrawalCtx : ScriptContext :=
  rewardingCtx (harvestTxInfo (scriptCredential stakeHash) [treasuryOutput 5_000_000] 0)

/-- A negative withdrawal. -/
def negativeWithdrawalCtx : ScriptContext :=
  rewardingCtx (harvestTxInfo (scriptCredential stakeHash) [treasuryOutput 5_000_000] (-1))

/-- The same harvest whose continuation carries a reference script. -/
def harvestWithReferenceScriptCtx : ScriptContext :=
  rewardingCtx
    (harvestTxInfo (scriptCredential stakeHash) [referenceScriptOutput 5_000_000] 1_000_000)

/-- The same harvest with no withdrawal entry at all for the account: the
`expect Some(amount)` fails the transaction rather than returning `False`. -/
def missingWithdrawalCtx : ScriptContext :=
  rewardingCtx
    { harvestTxInfo (scriptCredential stakeHash) [treasuryOutput 5_000_000] 1_000_000 with
      txInfoWdrl := [] }

/-- The same harvest whose `account` is a **key** credential: the `withdraw` body
`expect`s a `Script` credential (the ledger only dispatches a script stake
credential, so a key here is a malformed context). The withdrawal entry matches
the account, so only the credential kind differs. -/
def keyAccountCtx : ScriptContext :=
  rewardingCtxWith (vkCredential stakeHash)
    (harvestTxInfo (vkCredential stakeHash) [treasuryOutput 5_000_000] 1_000_000)

/-- The accepted registration: this script's stake credential, `Script(stake_hash)`,
joining the reward account. -/
def registerCtx : ScriptContext :=
  publishingCtx (baseTxInfo [] [registerCertificate] [] []) registerCertificate

/-- The same witness as a **deregistration**, which `accept_registration`
refuses for good: a deregistered reward account would make every harvest fail. -/
def unregisterCtx : ScriptContext :=
  publishingCtx (baseTxInfo [] [unregisterCertificate] [] []) unregisterCertificate

/-- A combined register-and-delegate certificate with the poll that would justify
a delegation: deliberately not accepted, because it would carry the delegation
past the vote rule's certificate shape. -/
def registerAndDelegateCtx : ScriptContext :=
  publishingCtx
    (delegationTxInfo delegationEffect [delegationEffect, poolA]
      [registerAndDelegateCertificate poolA] true)
    (registerAndDelegateCertificate poolA)

/-- **Accepted delegation.** The poll closed with `EndProposal { winner:
Some(delegation_effect) }`, commits `results = [delegation_effect, poolA]`, the
effect's withdraw-0 is present, and the sole certificate touching this credential
delegates block production to `poolA`. -/
def votedDelegationCtx : ScriptContext :=
  publishingCtx
    (delegationTxInfo delegationEffect [delegationEffect, poolA] [delegationCertificate poolA] true)
    (delegationCertificate poolA)

/-- The same transaction whose poll closed with no winner at all. -/
def noWinnerDelegationCtx : ScriptContext :=
  publishingCtx
    { delegationTxInfo delegationEffect [delegationEffect, poolA] [delegationCertificate poolA] true with
      txInfoRedeemers := [spendRedeemer (ref 0) noWinnerRedeemer] }
    (delegationCertificate poolA)

/-- The same transaction whose poll named a *different* winner: any other effect
(bounds change, fee term) must not carry a delegation. -/
def anotherWinnerDelegationCtx : ScriptContext :=
  publishingCtx
    (delegationTxInfo otherEffect [delegationEffect, poolA] [delegationCertificate poolA] true)
    (delegationCertificate poolA)

/-- The same transaction without the fixed effect's withdraw-0: being named the
winner is not enough, the effect must run. -/
def withoutEffectWithdrawalCtx : ScriptContext :=
  publishingCtx
    (delegationTxInfo delegationEffect [delegationEffect, poolA] [delegationCertificate poolA] false)
    (delegationCertificate poolA)

/-- The same transaction delegating to a pool the poll did **not** commit: the
certificate cannot pick its own target. -/
def delegationToAnotherPoolCtx : ScriptContext :=
  publishingCtx
    (delegationTxInfo delegationEffect [delegationEffect, poolA] [delegationCertificate poolB] true)
    (delegationCertificate poolB)

/-- The same transaction whose poll commits another option first
(`results[0] != delegation_effect`). -/
def delegationFirstOptionCtx : ScriptContext :=
  publishingCtx
    (delegationTxInfo delegationEffect [otherEffect, poolA] [delegationCertificate poolA] true)
    (delegationCertificate poolA)

/-- The same transaction with a second certificate touching this stake
credential: a re-delegation riding along could change the outcome. -/
def twoDelegationCertificatesCtx : ScriptContext :=
  publishingCtx
    (delegationTxInfo delegationEffect [delegationEffect, poolA]
      [delegationCertificate poolA, delegationCertificate poolB] true)
    (delegationCertificate poolA)

/-- The same transaction whose sole certificate is a **vote** delegation, which
the delegation arm's inner `when` refuses. -/
def voteDelegationCtx : ScriptContext :=
  publishingCtx
    (delegationTxInfo delegationEffect [delegationEffect, poolA] [voteDelegationCertificate] true)
    voteDelegationCertificate

/-- The accepted harvest invoked under the **spend** purpose instead: the wallet
script's own purpose, which this stake script does not answer. The wrapper's
`else(_) { fail }` refuses it. -/
def spendPurposeCtx : ScriptContext :=
  { harvestCtx with scriptContextScriptInfo := .SpendingScript (ref 0) (some walletDatum) }

/-- The accepted harvest invoked under the **mint** purpose instead. -/
def mintPurposeCtx : ScriptContext :=
  { harvestCtx with scriptContextScriptInfo := .MintingScript treasuryPaymentHash }

/-! ## Running the compiled handler -/

/-- Run the compiled handler on `ctx`, applying the validator's four parameters
as `Data` (`treasury_payment_hash`, `wallet_token_name`, `proposal_policy`,
`delegation_effect`), then the `ScriptContext`. The single flat carries both
purpose dispatches. -/
def runWith (treasury walletName policy effect : ByteString) (ctx : ScriptContext) :=
  cekExecuteProgram withdrawValidator
    [toTerm treasury, toTerm walletName, toTerm policy, toTerm effect, toTerm ctx] 5000000

/-- The handler run with the validator's nominal parameters. -/
def run (ctx : ScriptContext) :=
  runWith treasuryPaymentHash walletTokenName proposalPolicy delegationEffect ctx

/-- The compiled validator **accepts** `ctx` (halts with unit). -/
def accepts (ctx : ScriptContext) : Prop := run ctx = .Halt (.VCon Const.Unit)

/-- The compiled validator **rejects** `ctx`. -/
def rejects (ctx : ScriptContext) : Prop := ¬ accepts ctx

/-- The compiled validator run with another `wallet_token_name` parameter
**rejects** `ctx`. -/
def rejectsWith (walletName : ByteString) (ctx : ScriptContext) : Prop :=
  ¬ (runWith treasuryPaymentHash walletName proposalPolicy delegationEffect ctx
      = .Halt (.VCon Const.Unit))

/-! ## Theorems

### The `withdraw` handler -/

/-- **Completeness (withdraw).** A harvest that withdraws 1_000_000 lovelace from
this stake credential and lands them in a treasury continuation - the base
address, the wallet NFT, an inline `WalletDatum`, no reference script - is
accepted: the funds can go nowhere else, so no signature or vote is needed. -/
theorem harvest_accepts : accepts harvestCtx := by
  blaster

/-- **Completeness (withdraw).** The same harvest with an unrelated payout to a
stranger alongside it is accepted: the rule asks for *some* harvest-shaped
output, not for the only one. -/
theorem harvest_with_another_output_accepts : accepts harvestWithAnotherOutputCtx := by
  blaster

/-- **Robustness (withdraw).** The same withdrawal paying a stranger's key
address the treasury value is rejected: the harvest must recreate the treasury
address, and payment credential alone is not it. -/
theorem harvest_elsewhere_rejected : rejects harvestElsewhereCtx := by
  blaster

/-- **Robustness (withdraw).** The same withdrawal paying the treasury
**enterprise** address is rejected: the stake credential is part of the address
the wallet's rules recreate, so a stake-less output is not spendable as a
continuation. -/
theorem harvest_to_the_enterprise_address_rejected : rejects harvestToEnterpriseCtx := by
  blaster

/-- **Robustness (withdraw).** The same withdrawal whose continuation carries a
foreign datum is rejected: it must decode as a `WalletDatum`. -/
theorem harvest_with_a_foreign_datum_rejected : rejects harvestWithForeignDatumCtx := by
  blaster

/-- **Robustness (withdraw).** The same withdrawal whose continuation lacks the
wallet NFT is rejected: the datum and address alone would create a UTxO the
wallet cannot spend. -/
theorem harvest_without_the_wallet_nft_rejected : rejects harvestWithoutNftCtx := by
  blaster

/-- **Robustness (withdraw).** The same withdrawal whose continuation is short of
what was withdrawn is rejected: `lovelace_of(output) >= amount`. -/
theorem harvest_short_of_the_withdrawal_rejected : rejects harvestShortCtx := by
  blaster

/-- **Robustness (withdraw).** A zero withdrawal is rejected: this script must
never be the generic withdraw-0 witness another contract's `is_authorized` finds
by mere presence. -/
theorem zero_withdrawal_rejected : rejects zeroWithdrawalCtx := by
  blaster

/-- **Robustness (withdraw).** A negative withdrawal is rejected. -/
theorem negative_withdrawal_rejected : rejects negativeWithdrawalCtx := by
  blaster

/-- **Robustness (withdraw).** The same harvest whose continuation carries a
reference script is rejected: the harvest shape admits none. -/
theorem harvest_with_a_reference_script_rejected : rejects harvestWithReferenceScriptCtx := by
  blaster

/-- **Robustness (withdraw).** The same harvest with no withdrawal entry for the
account is rejected: `expect Some(amount)` fails the transaction - the missing
entry is not read as `0`. -/
theorem missing_withdrawal_entry_rejected : rejects missingWithdrawalCtx := by
  blaster

/-- **Robustness (withdraw).** The same harvest whose `account` is a **key**
credential is rejected: the body `expect`s `Script(_)`. The withdrawal entry
matches that key, so the only difference is the credential kind. -/
theorem key_account_credential_rejected : rejects keyAccountCtx := by
  blaster

/-- **Robustness (withdraw).** The accepted harvest is rejected when the
`wallet_token_name` parameter names a different asset: the NFT is the wallet's
identity, and the parameter is what pins it. -/
theorem wrong_wallet_token_name_rejected :
    rejectsWith "OTHER_WALLET_TOKEN" harvestCtx := by
  blaster

/-- **Robustness (the wrapper).** The accepted harvest invoked under the
**spend** purpose is rejected: this stake script answers only the withdraw and
publish purposes. The context differs from `harvest_accepts` in exactly
`scriptContextScriptInfo`. -/
theorem spend_purpose_rejected : rejects spendPurposeCtx := by
  blaster

/-- **Robustness (the wrapper).** The accepted harvest invoked under the **mint**
purpose is rejected by the same dispatch. -/
theorem mint_purpose_rejected : rejects mintPurposeCtx := by
  blaster

/-! ### The `publish` handler -/

/-- **Completeness (publish).** Registering this script's stake credential is
accepted: the reward account comes alive without any vote, and permissionlessly. -/
theorem publish_register_accepts : accepts registerCtx := by
  blaster

/-- **Robustness (publish).** A deregistration is rejected: `accept_registration`
refuses every other certificate, so the reward account can never be deregistered
out from under a harvest. -/
theorem publish_unregister_rejected : rejects unregisterCtx := by
  blaster

/-- **Robustness (publish).** A combined register-and-delegate certificate is
rejected even with the poll that would justify a delegation: the shape itself is
refused, because it would carry a delegation past the vote rule. -/
theorem publish_register_and_delegate_rejected : rejects registerAndDelegateCtx := by
  blaster

/-- **Completeness (publish, delegation).** A delegation to the pool the poll
committed is accepted: the poll closed naming the fixed effect, the effect's
withdraw-0 ran, and the sole certificate touching this credential delegates to
the committed pool. -/
theorem publish_voted_delegation_accepts : accepts votedDelegationCtx := by
  blaster

/-- **Robustness (publish).** The same delegation whose poll closed with no
winner is rejected. -/
theorem publish_delegation_without_a_winner_rejected : rejects noWinnerDelegationCtx := by
  blaster

/-- **Robustness (publish).** The same delegation whose poll named another effect
is rejected: any other winner (a bounds change, a fee term) must not carry a
delegation. -/
theorem publish_delegation_named_by_another_winner_rejected : rejects anotherWinnerDelegationCtx := by
  blaster

/-- **Robustness (publish).** The same delegation without the effect's withdraw-0
is rejected: the winner's effect must actually run. -/
theorem publish_delegation_without_the_effect_withdrawal_rejected :
    rejects withoutEffectWithdrawalCtx := by
  blaster

/-- **Robustness (publish).** The same delegation to a pool the poll did not
commit is rejected: the certificate cannot pick its own target. -/
theorem publish_delegation_to_another_pool_rejected : rejects delegationToAnotherPoolCtx := by
  blaster

/-- **Robustness (publish).** The same delegation whose poll commits another
option first is rejected: `results[0]` must be the fixed effect. -/
theorem publish_delegation_poll_first_option_rejected : rejects delegationFirstOptionCtx := by
  blaster

/-- **Robustness (publish).** The same delegation with a second certificate
touching this credential is rejected: a re-delegation riding along could change
the outcome. -/
theorem publish_two_delegation_certificates_rejected : rejects twoDelegationCertificatesCtx := by
  blaster

/-- **Robustness (publish).** A vote delegation is rejected: only
`DelegateBlockProduction` is accepted, so this stake credential cannot be used to
carry a DRep choice. -/
theorem publish_vote_delegation_rejected : rejects voteDelegationCtx := by
  blaster

end Formal.Treasury.Stake.Datum
