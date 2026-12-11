//// Treasury stake-credential rules (Blueprint B).
////
//// The treasury sits at a **base address**: `payment = the wallet script,
//// stake = this script`. The stake credential therefore governs three things,
//// through the `withdraw` purpose (reward withdrawals) and the `publish`
//// purpose (stake certificates):
////
////  1. **Harvest** — anyone may pull the reward account into the treasury. No
////     signature and no vote is required, because the rule leaves the funds
////     nowhere else to go: the withdrawn lovelace must land in a wallet
////     continuation at the treasury address, carrying the wallet's NFT and an
////     inline `WalletDatum`. That is exactly the shape
////     `smart_wallet.validate_deposit` recreates and `validate_spend_continuation`
////     can later spend, so a harvest can never "donate" an unspendable UTxO.
////     A zero withdrawal is refused: this script must never act as the
////     withdraw-0 witness that satisfies another contract's `is_authorized`.
////
////  2. **Registration** — importing the library's
////     `withdraw_zero.accept_registration` accepts only `RegisterCredential`
////     and refuses `UnregisterCredential` for good. The deposit is paid by the
////     transaction; when the treasury pays it, the wallet's own spend rules
////     govern that spend. Refusing deregistration keeps the reward account
////     alive so a harvest can never be made to fail by deregistering it.
////     `RegisterAndDelegateCredential` is deliberately **not** accepted: it
////     would carry a delegation past the vote rule below.
////
////  3. **Delegation** — only on a DAO vote. The transaction must spend a poll
////     that closed with `EndProposal { winner }` naming the **fixed**
////     `delegation_effect` script, that effect's withdraw-0 must be present,
////     and the delegation certificate must target the pool committed in the
////     poll's immutable `results` list at index 1. The effect takes only the
////     proposal policy, so its hash exists before this validator: there is no
////     `stake <-> effect` hash cycle. This validator pins that one hash and
////     checks the certificate itself; the effect proves the poll. See
////     `treasury/stake_delegation` for the effect and the trust chain.
////
//// Why the poll's `results` list. `ProposalDatum` has no free field, and the
//// library's continuation check preserves only the proposal NFT and the datum
//// (an extra "intent" UTxO could be swapped after the vote). `results` is the
//// only arbitrary, immutable field, so a delegation poll declares
//// `results = [delegation_effect, pool]`: option 0 is the executable approval,
//// option 1 is the 28-byte pool commitment. `results[0]` is pinned to the
//// effect and the vote can only execute it; the effect re-checks the same
//// pair. The pool id is never read from the certificate alone, so a
//// certificate cannot pick its own target.
////
//// > [!CAUTION]
//// > A voter can vote option 1 (the pool commitment). If that option wins
//// > above the `execute` threshold the poll cannot close (there is no script
//// > at the pool id to withdraw from). Community tooling must vote option 0.
//// > This is the price of using the only free slot the library's datum offers;
//// > an intent UTxO was rejected because it is not preserved by the proposal
//// > continuation.
////
//// See `openspec/changes/bounded-liquidity-dao` (capability
//// `bounded-treasury`).

use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{ScriptHash}
use cardano/address.{Address, Credential, Inline, Script}
use cardano/assets.{AssetName, PolicyId, has_any_nft, has_nft, lovelace_of}
use cardano/certificate.{
  Certificate, DelegateBlockProduction, DelegateCredential,
  RegisterAndDelegateCredential, RegisterCredential, StakePoolId,
  UnregisterCredential,
}
use cardano/transaction.{InlineDatum, Input, Output, Transaction}
use contracts_library/dao/proposal/effect.{am_i_the_winner}
use contracts_library/dao/types.{ProposalDatum}
use contracts_library/smart_wallet/types as wallet_types
use contracts_library/withdraw_zero.{accept_registration}

/// The `withdraw` rule: a positive reward withdrawal lands in a spendable
/// wallet continuation at the treasury base address.
///
/// > [!WARNING]
/// > Fails the transaction when the reward account is absent from the
/// > withdrawals (the ledger only invokes this handler for a withdrawal that is
/// > present) or when no output satisfies the harvest shape.
pub fn validate_withdrawal(
  treasury_payment_hash: ScriptHash,
  wallet_token_name: AssetName,
  account: Credential,
  self: Transaction,
) -> Bool {
  expect Some(amount) = pairs.get_first(self.withdrawals, account)
  and {
    amount > 0,
    list.any(
      self.outputs,
      fn(output) {
        is_treasury_harvest(
          output,
          treasury_payment_hash,
          wallet_token_name,
          account,
          amount,
        )
      },
    ),
  }
}

/// A wallet continuation at the treasury base address: exactly the shape the
/// wallet's spend validator will accept later. The NFT is load-bearing —
/// without it the wallet cannot spend the UTxO (its spend/deposit paths require
/// the wallet NFT), so a datum-only output would be a loss disguised as a
/// deposit.
fn is_treasury_harvest(
  output: Output,
  treasury_payment_hash: ScriptHash,
  wallet_token_name: AssetName,
  account: Credential,
  amount: Int,
) -> Bool {
  let treasury_address = Address {
    payment_credential: Script(treasury_payment_hash),
    stake_credential: Some(Inline(account)),
  }
  and {
    output.address == treasury_address,
    output.reference_script == None,
    has_nft(output.value, treasury_payment_hash, wallet_token_name),
    lovelace_of(output.value) >= amount,
    when output.datum is {
      InlineDatum(data) -> {
        expect wallet_types.WalletDatum { .. } = data
        True
      }
      _ -> False
    },
  }
}

/// The `publish` rule for stake certificates. Registration is the library's
/// permissionless predicate; everything else is either refused or must carry
/// the DAO's delegation mandate.
pub fn validate_certificate(
  proposal_policy: PolicyId,
  delegation_effect: ScriptHash,
  certificate: Certificate,
  self: Transaction,
) -> Bool {
  when certificate is {
    RegisterCredential { credential: Script(_), .. } ->
      accept_registration(certificate)
    DelegateCredential { credential: Script(own_hash), delegate } ->
      when delegate is {
        DelegateBlockProduction { stake_pool } ->
          when authorized_target(proposal_policy, delegation_effect, self) is {
            Some(pool) -> and {
                stake_pool == pool,
                exactly_one_delegation(own_hash, self),
              }
            None -> False
          }
        _ -> False
      }
    _ -> False
  }
}

/// The pool the DAO authorised in this transaction, from a closed poll whose
/// declared winner is `effect_hash` **and** whose winning effect withdrew.
///
/// The proposal validator pinned at `proposal_policy` is the source of truth
/// for the tally and the execute threshold; this only reads the immutable
/// commitment the poll carries.
pub fn authorized_target(
  proposal_policy: PolicyId,
  effect_hash: ScriptHash,
  self: Transaction,
) -> Option<StakePoolId> {
  if am_i_the_winner(proposal_policy, effect_hash, self) && pairs.has_key(
    self.withdrawals,
    Script(effect_hash),
  ) {
    proposal_pool(proposal_policy, effect_hash, self)
  } else {
    None
  }
}

/// The poll's committed pool: `ProposalDatum.results = [effect_hash, pool]`.
///
/// > [!WARNING]
/// > Fails the transaction when the single proposal input's inline datum does
/// > not decode as a `ProposalDatum`. Every real poll carries one; a malformed
/// > lookalike must not be allowed to satisfy the rule.
fn proposal_pool(
  proposal_policy: PolicyId,
  effect_hash: ScriptHash,
  self: Transaction,
) -> Option<StakePoolId> {
  when
    list.filter(
      self.inputs,
      fn(input) { is_proposal_input(input, proposal_policy) },
    )
  is {
    [input] ->
      when input.output.datum is {
        InlineDatum(data) -> {
          expect ProposalDatum { results, .. } = data
          when results is {
            [effect, pool] ->
              if effect == effect_hash {
                Some(pool)
              } else {
                None
              }
            _ -> None
          }
        }
        _ -> None
      }
    _ -> None
  }
}

/// A proposal input is the poll itself: spent from the pinned proposal script
/// and carrying an NFT under that same policy. This mirrors the predicate the
/// library's `am_i_the_winner` uses, because both must read the same input.
fn is_proposal_input(input: Input, proposal_policy: PolicyId) -> Bool {
  and {
    input.output.address.payment_credential == Script(proposal_policy),
    has_any_nft(input.output.value, proposal_policy),
  }
}

/// Exactly one certificate touches this stake credential, and it is a
/// `DelegateCredential`. A second certificate (a re-delegation, a registration,
/// or a deregistration) could otherwise ride along and change the outcome.
fn exactly_one_delegation(own_hash: ScriptHash, self: Transaction) -> Bool {
  when
    list.filter(
      self.certificates,
      fn(certificate) { cert_credential(certificate) == Some(Script(own_hash)) },
    )
  is {
    [DelegateCredential { .. }] -> True
    _ -> False
  }
}

/// The script credential a certificate touches, if any.
pub fn cert_credential(certificate: Certificate) -> Option<Credential> {
  when certificate is {
    RegisterCredential { credential, .. } -> Some(credential)
    UnregisterCredential { credential, .. } -> Some(credential)
    DelegateCredential { credential, .. } -> Some(credential)
    RegisterAndDelegateCredential { credential, .. } -> Some(credential)
    _ -> None
  }
}
