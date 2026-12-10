# Spec Delta

## Purpose

Lets a treasury pay its operator a governed, capped service fee — a management fee on assets and a performance fee on yield above a benchmark — so a third party can be paid for operating the treasury without ever holding custody of it.

## ADDED Requirements

### Requirement: Fees go only to an allow-listed beneficiary

A service fee MUST be paid only to a beneficiary in the community-set allow-list, and MUST NOT be payable to an arbitrary address.

#### Scenario: Allow-listed beneficiary

- **WHEN** a fee is charged to the community-approved beneficiary
- **THEN** the transaction is accepted

#### Scenario: Unapproved beneficiary

- **WHEN** a fee is charged to an address that is not the approved beneficiary
- **THEN** the transaction is rejected on-chain

### Requirement: Management fee on assets

The system SHALL support a management fee expressed as an annual rate on the treasury's assets, charged to the beneficiary.

#### Scenario: Management fee accrues

- **WHEN** the configured management period elapses and the fee is charged
- **THEN** the beneficiary receives the rate applied to the treasury's assets

### Requirement: Performance fee on yield above a benchmark

The system SHALL support a performance fee on yield above a community-set benchmark, and the fee MUST be zero when yield is at or below that benchmark.

#### Scenario: Yield above the benchmark

- **WHEN** realized yield exceeds the benchmark
- **THEN** the beneficiary receives the configured share of the excess

#### Scenario: Yield at or below the benchmark

- **WHEN** realized yield does not exceed the benchmark
- **THEN** no performance fee is charged

### Requirement: Fees are capped

The fee charged in any period MUST NOT exceed the community-set caps for the management fee and the performance fee.

#### Scenario: Over the cap

- **WHEN** a fee charge would exceed a community-set cap
- **THEN** the transaction is rejected on-chain

### Requirement: Fee terms are governed and timelocked

The fee rates and the beneficiary MUST be changeable only through the governance path (propose → mandatory delay → apply).

#### Scenario: Changing the fee rate

- **WHEN** the community approves a fee-rate change
- **THEN** the change takes effect only after the mandatory delay

### Requirement: Fee charges are auditable

Each fee charge MUST be identifiable in its transaction (a dedicated output or event), so the community can account for every unit paid.

#### Scenario: Auditing a fee

- **WHEN** a fee is charged
- **THEN** the transaction contains an identifiable fee output to the beneficiary
