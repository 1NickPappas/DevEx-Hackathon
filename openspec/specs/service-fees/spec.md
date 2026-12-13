# service-fees Specification

## Purpose

Lets a treasury pay its operator a governed service fee — a share of the value the treasury actually moves — so a third party can be paid for operating the treasury without ever holding custody of it, and without the treasury depending on any off-chain data feed.

## Requirements

### Requirement: Fees go only to an allow-listed beneficiary

A service fee MUST be paid only to a beneficiary in the community-set allow-list, and MUST NOT be payable to an arbitrary address.

#### Scenario: Allow-listed beneficiary

- **WHEN** a fee is charged to the community-approved beneficiary
- **THEN** the transaction is accepted

#### Scenario: Unapproved beneficiary

- **WHEN** a fee is charged to an address that is not the approved beneficiary
- **THEN** the transaction is rejected on-chain

### Requirement: A charge is capped by the governed rate applied to what moved

A service fee MUST be charged per transaction as a share of the value the treasury actually moved in that transaction: for **every** asset the beneficiary receives, the amount received MUST NOT exceed `rate_bps` of that asset's net outflow from the treasury, so **no movement means no fee**. The rate is community-set and governed.

The comparison MUST be exact integer arithmetic (no rounding in the treasury's favour or the operator's).

#### Scenario: Charge within the governed rate

- **WHEN** a charge is at most the governed share of the treasury's outflow for every asset the beneficiary receives
- **THEN** the transaction is accepted

#### Scenario: Charge above the governed rate

- **WHEN** a charge exceeds the governed share of the treasury's outflow for any asset the beneficiary receives
- **THEN** the transaction is rejected on-chain

#### Scenario: No movement, no fee

- **WHEN** the treasury moves nothing of an asset
- **THEN** the beneficiary MUST NOT receive that asset as a fee

#### Scenario: ADA is bounded like any other asset

- **WHEN** the beneficiary receives ada as a fee
- **THEN** the ada received MUST satisfy the same rate bound against the treasury's ada outflow

### Requirement: Fees are capped

In addition to the per-transaction rate bound, the total fee charged in any period MUST NOT exceed the community-set caps.

#### Scenario: Over the cap

- **WHEN** a fee charge would exceed a community-set cap
- **THEN** the transaction is rejected on-chain

### Requirement: Fee terms are governed and timelocked

The fee rate and the beneficiary MUST be changeable only through the governance path (propose → mandatory delay → apply).

#### Scenario: Changing the fee rate

- **WHEN** the community approves a fee-rate change
- **THEN** the change takes effect only after the mandatory delay

### Requirement: Fee charges are auditable

Each fee charge MUST be identifiable in its transaction (a dedicated output to the beneficiary), so the community can account for every unit paid.

#### Scenario: Auditing a fee

- **WHEN** a fee is charged
- **THEN** the transaction contains an identifiable fee output to the beneficiary

### Requirement: Yield- and valuation-based fees stay off-chain

Any fee whose size depends on realized yield against a benchmark, or on a fiat valuation of the treasury, MUST be computed off-chain. **No oracle is consulted on-chain**: the on-chain rule is the rate bound of this capability, and it bounds whatever the off-chain computation produces.

#### Scenario: Performance fee

- **WHEN** the operator charges a performance fee computed off-chain
- **THEN** the on-chain rate bound still applies, and no benchmark or price is read on-chain

#### Scenario: No oracle dependency

- **WHEN** the treasury charges any fee
- **THEN** the transaction MUST validate with only on-chain data (its own inputs, outputs and the settings UTxO)
