# bounded-treasury Specification

## Purpose

Lets a community-owned treasury hold ADA and native tokens while restricting every spend to on-chain bounds — an approved recipient set, per-epoch caps, and a mandatory timelock on changing the terms — so a third party can operate the treasury without ever holding custody of it.

## Requirements

### Requirement: Treasury holds multiple assets

The treasury SHALL hold ADA and arbitrary native tokens in a single script-controlled wallet UTxO, with no per-asset vault.

#### Scenario: Mixed bundle at rest

- **WHEN** the treasury is funded with ADA and several native tokens
- **THEN** all of them reside in the treasury's wallet UTxO at its script address

### Requirement: Spending requires the signature floor

Every spend from the treasury MUST be authorized by at least M of the N configured operators.

#### Scenario: Below the floor

- **WHEN** a spend is submitted with fewer than M operator approvals
- **THEN** the transaction is rejected on-chain

#### Scenario: At or above the floor

- **WHEN** a spend is submitted with at least M operator approvals
- **THEN** the transaction is accepted, subject to the remaining bounds

### Requirement: Operators are governable and replaceable

The community MUST be able to add or remove operators and to rotate the service provider, so an operator's mandate is revocable on-chain.

#### Scenario: Rotating an operator

- **WHEN** the community approves removing an operator and adding another
- **THEN** spends signed by the old operator are rejected and the new operator's are accepted

### Requirement: Recipient allow-list

A spend MUST send value only to recipients whose payment credential is in the community-set allow-list, or back to the treasury itself.

#### Scenario: Approved venue

- **WHEN** operators send funds to an allow-listed DEX or lending script credential
- **THEN** the transaction is accepted

#### Scenario: Unapproved address

- **WHEN** operators attempt to send funds to a credential not in the allow-list
- **THEN** the transaction is rejected on-chain

### Requirement: Per-epoch spending cap in ADA

The total ADA value leaving the treasury within one epoch MUST NOT exceed the community-set ADA cap.

#### Scenario: Within the cap

- **WHEN** a spend keeps the epoch's cumulative ADA outflow at or below the cap
- **THEN** the transaction is accepted

#### Scenario: Over the cap

- **WHEN** a spend would push the epoch's cumulative ADA outflow above the cap
- **THEN** the transaction is rejected on-chain

### Requirement: Per-asset epoch spending cap

For each allow-listed native asset, the total leaving the treasury within one epoch MUST NOT exceed that asset's community-set cap.

#### Scenario: Token over its cap

- **WHEN** a spend would push an allow-listed token's cumulative epoch outflow above its cap
- **THEN** the transaction is rejected on-chain

### Requirement: Asset allow-list

Only assets in the community-set allow-list MUST be able to leave the treasury.

#### Scenario: Non-allow-listed asset

- **WHEN** operators attempt to move an asset that is not in the allow-list
- **THEN** the transaction is rejected on-chain

### Requirement: Recipient datum conformance

When value is sent to a script recipient, the output datum MUST satisfy that recipient's expected shape.

#### Scenario: Wrong datum

- **WHEN** a spend pays an allow-listed script with a datum the recipient does not accept
- **THEN** the transaction is rejected on-chain

### Requirement: Where each bound lives, and how it changes

Every bound MUST be enforced on-chain, and no bound may exist only as a declaration that nothing enforces. The **spending bounds** (recipient allow-list, asset allow-list, ADA epoch cap, per-asset epoch caps) are per-instance parameters of the wallet's delegated restriction scripts: they are fixed at deployment, so raising a cap requires replacing the script rather than editing a value, and there is no window in which the cap is absent. The **operator M-of-N config** and the **service-fee terms** are carried by community-governed settings UTxOs, read by the wallet and by the fee script as reference inputs, and change only through `Propose -> apply delay -> Apply`.

#### Scenario: Changing a spending bound

- **WHEN** the community approves a new recipient allow-list or a different epoch cap
- **THEN** it takes effect only by registering the new parameterised script and deregistering the old, through the wallet's governed permission update, which the DAO authorises

#### Scenario: Changing the operator set or the fee terms

- **WHEN** the community approves an operator change or a fee-term change
- **THEN** it is written to the settings UTxO and takes effect only after the mandatory apply delay

### Requirement: Degenerate bounds are rejected

A bound MUST NOT be settable to a value that defeats it. The settings predicate rejects, on-chain, a zero-second or sub-floor apply delay and an out-of-band fee rate. A degenerate parameter set — a non-positive cap or period — is rejected on-chain at registration, by the restriction script's own parameter predicate in its `publish` handler, so such a script can never enter the wallet.

#### Scenario: Zero delay

- **WHEN** a bounds change proposes a zero-second apply delay
- **THEN** the settings predicate rejects it on-chain

#### Scenario: A cap that bounds nothing

- **WHEN** a restriction script would be registered with a non-positive cap or period
- **THEN** its registration is rejected on-chain

### Requirement: Idle ADA earns staking rewards

The treasury's stake credential SHALL stay delegated so idle ADA earns native staking rewards without lockup or slashing risk.

#### Scenario: Treasury at rest

- **WHEN** the treasury holds ADA that is not deployed
- **THEN** it is delegated to a stake pool and accrues staking rewards
