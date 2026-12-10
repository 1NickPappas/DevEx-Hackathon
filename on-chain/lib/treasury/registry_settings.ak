//// Registry settings — the upgradeability registry's own datum policy.
////
//// The registry is a settings instance whose `current` value is a map from a
//// protocol validator's own script hash to the script hash of its active
//// delegate (`contracts_library/upgradeability/registry`). Consumers read it by
//// **reference input** and decode it on every spend, so the one thing that must
//// never be true is that an *applied* value cannot be decoded: a registry a
//// forwarder cannot read makes every spend through that forwarder fail.
////
//// That is why the registry needs its own fork rather than riding the library
//// `settings` validator. There `validate_datum` is a stub, so a governed
//// `Propose` may queue anything at all and the matching `Apply` installs it.
//// `treasury/settings.validate_datum` closes that hole for the treasury's own
//// terms; this closes it for the registry, over the registry's shape.
////
//// Two deliberate differences from `treasury/settings`:
////
//// * the predicate *is* the library's own decoder (see `validate_datum`), so
////   the shape we accept and the shape consumers decode cannot drift apart;
//// * the timelock is a **deployment parameter**, because a registry's `current`
////   is a bare map with nowhere to carry a delay. Fixing it at deployment is
////   the stronger choice: a governed `Apply` can never shorten it.
////
//// `Close` is refused here as well, so the registry can never be bricked even
//// if its `apply_auth` were ever wired to something that would admit a `Close`.
////
//// See `openspec/changes/bounded-liquidity-dao` (capabilities
//// `upgradeability`, `bounded-treasury`).

use aiken/collection/dict
use aiken/collection/list
use aiken/primitive/bytearray
use cardano/address.{Credential}
use cardano/transaction.{OutputReference, Transaction}
use contracts_library/settings/reference
use contracts_library/settings/types.{Close, SettingsDatum, SpendRedeemer}
use contracts_library/upgradeability/registry

/// The smallest timelock a registry may be deployed with (1 minute, in ms).
///
/// A floor, not a recommendation: it lets the governed round be demonstrable on
/// a devnet, where chain time tracks wall clock, while still forcing a
/// deployment to declare *some* delay. Checked at mint, which is the only
/// moment a compile-time parameter can be checked at all.
pub const min_apply_delay: Int = 60_000

/// Whether `data` is an admissible registry.
///
/// The check *is* `registry.decode_registry`: it fails on anything that is not a
/// Plutus `Map` of 28-byte script hashes whose keys are in strictly ascending
/// byte order, and on duplicate keys. Reusing the consumers' own decoder rather
/// than restating the shape here is the point - a value this predicate admits is
/// exactly a value `registry.lookup` is able to read.
///
/// Note what is deliberately **not** required: the map may be empty. A registry
/// is born empty (delegates are registered afterwards by governed `Propose`),
/// and unregistering can be a legitimate act. An empty map makes forwarders
/// *refuse* - nothing is admitted - rather than *break*: the entry a lookup
/// needs is simply absent, and the next governed change restores it.
pub fn validate_datum(data: Data) -> Bool {
  let decoded = registry.decode_registry(data)
  // > [!IMPORTANT]
  // > The decoded map is *used*, never merely bound. An unused binding is
  // > optimised away in Aiken ("programs with or without unused variables are
  // > semantically equivalent"), so a predicate that bound and discarded it
  // > would compile to one that checks nothing at all - which is precisely the
  // > failure this fork exists to prevent. Verified the hard way: with a
  // > discarded binding, an `I(0)` datum was accepted.
  //
  // Every key must be a usable validator hash. A lookup is by `own_hash`, so a
  // key that is not 28 bytes can never resolve, and admitting one only invites
  // a registry padded with entries nothing can reach. (The decoder already
  // enforces the map's shape, ascending unique keys, and 28-byte values.)
  list.all(dict.keys(decoded), fn(key) { bytearray.length(key) == 28 })
}

/// Whether a deployment's declared timelock is admissible.
///
/// This is a parameter, so it cannot be checked by the datum predicate; mint is
/// the only moment it can be checked, and the only moment it needs to be.
pub fn validate_deployment(apply_delay: Int) -> Bool {
  apply_delay >= min_apply_delay
}

/// The registry's spend path: the library's `Propose` -> `apply_delay` ->
/// `Apply` protocol, with the timelock the deployment declares and `Close`
/// refused outright.
pub fn validate_spend(
  propose_auth: Credential,
  apply_auth: Credential,
  apply_delay: Int,
  datum: Option<SettingsDatum>,
  redeemer: SpendRedeemer,
  own_ref: OutputReference,
  self: Transaction,
) -> Bool {
  when redeemer is {
    Close -> fail
    _ ->
      reference.reference_spend(
        propose_auth,
        apply_auth,
        apply_delay,
        datum,
        redeemer,
        own_ref,
        self,
        validate_datum,
      )
  }
}
