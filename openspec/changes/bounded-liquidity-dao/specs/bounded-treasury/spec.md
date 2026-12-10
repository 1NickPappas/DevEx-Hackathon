# Spec Delta

## Purpose

Lets a community-owned treasury hold ADA and native tokens while restricting every spend to on-chain bounds the community sets — an approved recipient set, per-epoch caps, and a timelock on changing those bounds.

## ADDED Requirements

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

### Requirement: Bounds are community-set and timelocked

The bounds MUST be read from a single community-governed settings UTxO, and a change to them MUST take effect only after a mandatory delay.

#### Scenario: Change applies after the delay

- **WHEN** an approved bounds change has waited the mandatory delay
- **THEN** it can be applied and the treasury enforces the new bounds

### Requirement: Degenerate bounds are rejected

A bounds change MUST be rejected on-chain if it sets a zero-second delay or removes a spending cap (an unbounded cap).

#### Scenario: Zero delay

- **WHEN** a bounds change proposes a zero-second apply delay
- **THEN** the settings predicate rejects it on-chain

#### Scenario: Unbounded cap

- **WHEN** a bounds change proposes to remove or unbound a spending cap
- **THEN** the settings predicate rejects it on-chain

### Requirement: Idle ADA earns staking rewards

The treasury's stake credential SHALL stay delegated so idle ADA earns native staking rewards without lockup or slashing risk.

#### Scenario: Treasury at rest

- **WHEN** the treasury holds ADA that is not deployed
- **THEN** it is delegated to a stake pool and accrues staking rewards
