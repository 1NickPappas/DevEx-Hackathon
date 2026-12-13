# dao-governance Specification

## Purpose

Lets governance-token holders set the treasury's bounds collectively — stake into positions, propose changes, vote by stake weight, and execute the winning option — without the last-second vote cancellation that can flip a close decision.

## Requirements

### Requirement: Stake positions

A holder SHALL stake governance tokens into a position UTxO whose owner is established by proof-of-spend, and voting weight MUST equal the tokens staked.

#### Scenario: Stake to gain weight

- **WHEN** a holder stakes governance tokens into a position
- **THEN** their voting weight on live proposals equals the tokens staked

### Requirement: Proposal lifecycle

A proposal MUST move through Draft, Voting and Tally states, and MUST resolve to an effect only when its thresholds are met.

#### Scenario: Threshold met

- **WHEN** voting ends with the proposal's thresholds satisfied
- **THEN** the proposal resolves to its effect script

#### Scenario: Threshold not met

- **WHEN** voting ends without the thresholds satisfied
- **THEN** the proposal closes without executing an effect

### Requirement: Locks freeze the largest commitment

While a proposal is live, a holder's staked tokens MUST be locked, and the locked amount MUST be the holder's largest single commitment rather than the sum of their commitments, so a holder can vote on several proposals without splitting their tokens.

#### Scenario: Two live proposals

- **WHEN** a holder commits to two live proposals
- **THEN** the locked amount is their single largest commitment, not the sum

### Requirement: Effect execution

The winning option's effect script MUST execute the approved action, such as proposing a change to the treasury's bounds.

#### Scenario: Effect proposes a bounds change

- **WHEN** a proposal that changes the bounds wins
- **THEN** its effect script proposes the change to the settings UTxO

### Requirement: Pre-deadline cancellation lock

Cancelling a vote MUST be rejected within a cutoff window before voting ends, so a close decision cannot be flipped at the last second.

#### Scenario: Cancel before the cutoff

- **WHEN** a voter cancels a vote before the cutoff window opens
- **THEN** the cancellation is accepted

#### Scenario: Cancel inside the cutoff

- **WHEN** a voter attempts to cancel a vote inside the cutoff window before voting ends
- **THEN** the cancellation is rejected on-chain

### Requirement: Configurable timings and thresholds

The voting window, the cancellation cutoff, and the proposal thresholds MUST be configurable per deployment.

#### Scenario: Deployment parameters

- **WHEN** the governance contracts are deployed
- **THEN** the voting window, cutoff and thresholds are set as parameters
