# liquidity-adapter Specification

## Purpose

Lets bounded operators deploy treasury funds into approved DeFi venues (DEX liquidity and lending) and return positions to the treasury, with the adapter's logic repointable by governance without migrating treasury UTxOs.

The treasury's DeFi actions are to **participate** in venues that already exist: provide liquidity to an allow-listed pool, lend to an allow-listed market, borrow against a position where the venue supports it, and withdraw those positions back. It never creates a pool, a market, or any other venue-side object.

## Requirements

### Requirement: Participation, never creation

The treasury's DeFi actions MUST be limited to joining venues that already exist. Creating a pool, a market, or any venue-side object SHALL NOT be a treasury action and no bound authorises one: a venue's creation rules belong to the venue, and the treasury's allow-list names venues to join, not venues to build.

#### Scenario: Providing liquidity to an existing pool

- **WHEN** operators fund an allow-listed pool that already holds liquidity
- **THEN** the pool's position asset comes back to the adapter as a labelled position

#### Scenario: A devnet fixture needs a pool to exist

- **WHEN** a throwaway devnet has no pool to join
- **THEN** the pool is created by the test scaffolding, outside the treasury's bounds, and the treasury's own flows only ever join it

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

Each position MUST be tagged with an inline datum naming the venue and the position asset, so two positions returning to the same script address are not merged or ambiguous, and a client can read what a position is without decoding the venue's own schema.

#### Scenario: Two positions at one venue

- **WHEN** the treasury holds two positions at the same venue
- **THEN** each is a distinct, individually spendable UTxO, and each carries its own label

#### Scenario: An adapter output without a label

- **WHEN** a transaction leaves value at the adapter address without the position label
- **THEN** it is rejected on-chain

### Requirement: No discretionary custody

The adapter MUST NOT give any party discretionary control over treasury funds; every movement MUST be validated by the treasury's bounds.

#### Scenario: Operator cannot bypass the bounds

- **WHEN** an operator builds a transaction to move treasury funds outside the bounds
- **THEN** it is rejected on-chain regardless of operator signatures

#### Scenario: A position sent to a key

- **WHEN** a transaction spends a position UTxO and pays any part of it to a verification-key address
- **THEN** it is rejected: the treasury's own wallet, the adapter, and allow-listed venues are the only legal destinations

#### Scenario: Funding a venue without the position

- **WHEN** a spend pays an allow-listed venue and no output at the adapter carries that venue's position asset
- **THEN** it is rejected on-chain

#### Scenario: A spend that touches no venue

- **WHEN** a spend pays no allow-listed venue
- **THEN** the venue rules impose nothing, so the bound composes with the treasury's other flows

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

#### Scenario: A lending receipt

- **WHEN** the position asset is a lending receipt minted under the lending venue's own policy
- **THEN** it returns to the adapter under the same rule an LP token does

### Requirement: A position may collateralise a borrow

Where an allow-listed lending venue lets a supplier borrow against its own position, the treasury MAY borrow, and the borrow MUST move value only under the treasury's existing bounds.

#### Scenario: Borrowing against a lending position

- **WHEN** operators borrow against a labelled lending position at an allow-listed venue
- **THEN** the borrowed asset lands at a treasury-controlled output and the debt is labelled at the adapter, like any other position

#### Scenario: Borrowing past the epoch cap

- **WHEN** a borrow would commit collateral beyond the community's per-epoch cap
- **THEN** it is rejected by the same bound that caps every other outflow

#### Scenario: Who carries the liquidation risk

- **WHEN** a borrowed position's loan-to-value moves against the treasury
- **THEN** the venue's own liquidation rules apply: the community bounds the collateral it commits per epoch, not the venue's ratio

### Requirement: Adding a venue never moves treasury UTxOs

The allow-list MUST be a deployment parameter of the rules that read it, so supporting another pool or another protocol is a governed permissions change on the wallet plus a registry repoint, and never a migration of the treasury's UTxOs or positions.

#### Scenario: A second pool

- **WHEN** the community approves a wallet permissions update naming a second venue
- **THEN** the treasury may fund that venue without moving an existing position or UTxO

#### Scenario: A malformed allow-list

- **WHEN** a deployment lists a venue with no position policy, names the adapter itself, or lists the same venue twice
- **THEN** the bound refuses to register
