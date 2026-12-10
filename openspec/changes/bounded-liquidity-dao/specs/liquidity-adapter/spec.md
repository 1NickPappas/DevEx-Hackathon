# Spec Delta

## Purpose

Lets bounded operators deploy treasury funds into approved DeFi venues (DEX liquidity and lending) and return positions to the treasury, with the adapter's logic repointable by governance without migrating treasury UTxOs.

## ADDED Requirements

### Requirement: Only approved venues

The adapter MUST send treasury value only to venue script credentials in the community-set allow-list.

#### Scenario: Approved venue

- **WHEN** operators deploy funds into an allow-listed venue script
- **THEN** the transaction is accepted

#### Scenario: Unapproved venue

- **WHEN** operators attempt to deploy funds into a venue not in the allow-list
- **THEN** the transaction is rejected on-chain

### Requirement: Positions return to the treasury

Deploying funds MUST return the resulting position (LP token or lending receipt) to a treasury-controlled script output.

#### Scenario: LP token round-trip

- **WHEN** a DEX order is scooped
- **THEN** the LP token is received at the treasury's script address, not at an operator's key

### Requirement: Positions are distinguishable

Each position MUST be tagged with a unique NFT or a distinct datum, so two positions returning to the same script address are not merged or ambiguous.

#### Scenario: Two positions at one venue

- **WHEN** the treasury holds two positions at the same venue
- **THEN** each is a distinct, individually spendable UTxO

### Requirement: No discretionary custody

The adapter MUST NOT give any party discretionary control over treasury funds; every movement MUST be validated by the treasury's bounds.

#### Scenario: Operator cannot bypass the bounds

- **WHEN** an operator builds a transaction to move treasury funds outside the bounds
- **THEN** it is rejected on-chain regardless of operator signatures

### Requirement: Repointable adapter logic

The adapter's active logic MUST be resolvable through a governed registry, so the community can point it at an upgraded venue contract without moving treasury UTxOs.

#### Scenario: Venue upgrade

- **WHEN** a venue deploys an upgraded contract and the community approves a registry change
- **THEN** the adapter uses the new logic while the treasury UTxOs stay in place

### Requirement: Upgrades are governed and timelocked

A registry change MUST require the DAO's authorization and MUST take effect only after the mandatory delay.

#### Scenario: Unauthorized registry change

- **WHEN** a registry change is attempted without the DAO's authorization
- **THEN** it is rejected on-chain

### Requirement: Venue diversity

The adapter MUST support at least one DEX venue and at least one lending venue.

#### Scenario: DEX and lending legs

- **WHEN** the treasury deploys to a DEX pool and separately to a lending venue
- **THEN** both are supported through the same bounds
