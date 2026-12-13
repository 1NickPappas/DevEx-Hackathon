# dao-directory Specification

## Purpose

Makes every deployed DAO findable from the chain alone. Nothing else in the deployment can answer "which DAOs exist?": a wallet, its bounds, the settings instances and the registry are each parameterized by the deployment's seed UTxO, so no two DAOs share a script hash and there is nothing stable to ask about. The wildcard indexer queries that could have stood in for this are not available on the managed port, and every asset-name query still needs the policy first.

## Requirements

### Requirement: One global address

The project SHALL publish a parameterless on-chain policy, so its hash — and with it the address every entry lives at — is identical for every deployment, and a client MUST be able to enumerate every DAO by listing the UTxOs at that single address.

#### Scenario: Two DAOs, one query

- **WHEN** two DAOs have been deployed
- **THEN** one query for the UTxOs at the directory address returns one entry for each DAO

### Requirement: One entry per DAO, published atomically

A deployment SHALL mint exactly one directory entry, in the same transaction that mints the treasury NFT, and the entry's asset name MUST be a spent input's transaction id, so the name is globally unique and cannot be re-minted.

#### Scenario: Publishing an entry

- **WHEN** a deployment mints the wallet
- **THEN** that same transaction mints one entry to the directory address

#### Scenario: Two entries in one transaction

- **WHEN** a transaction mints two assets under the directory policy
- **THEN** the mint is rejected

#### Scenario: An entry with no deployment behind it

- **WHEN** a transaction mints an entry but does not mint the treasury NFT under the policy the entry names as its treasury
- **THEN** the mint is rejected

#### Scenario: A re-mint of a spent name

- **WHEN** a transaction mints an entry whose name is not the transaction id of an input it spends
- **THEN** the mint is rejected

### Requirement: An entry carries what a client cannot derive

An entry's datum SHALL carry the treasury's script hash, the proposal policy, the vote instance hash, and **both** settings instance hashes — the fee terms, whose `Propose` is what queues a change behind the timelock, and the wallet config, where the operator M-of-N lives — each of which is a function of the deployment's seed UTxO — so a client can locate the DAO's wallet, enumerate its proposals, and find its votes and its terms.

#### Scenario: Reading a DAO's state from its entry

- **WHEN** a client reads an entry
- **THEN** it can enumerate the DAO's proposals by the entry's proposal policy and locate the wallet, vote and settings UTxOs by the hashes the entry carries

### Requirement: An entry is well-formed and permanent

The directory policy SHALL accept an entry only when it lands at the policy's own address in a single output with an inline datum that decodes to the entry type with a non-empty label, and SHALL refuse to spend an entry, so a datum a client has read can neither be malformed nor replaced.

#### Scenario: A malformed entry

- **WHEN** a transaction mints an entry whose datum is absent, hashed rather than inlined, or does not decode to the entry type
- **THEN** the mint is rejected

#### Scenario: Spending an entry

- **WHEN** a transaction tries to spend an entry
- **THEN** the spend is rejected

### Requirement: The trust model is explicit

An entry SHALL be treated as a claim, not as proof: a parameterless policy cannot verify that a claimed treasury is this project's wallet script, because that script's hash is a function of the deployment's seed, so the directory is permissionless by construction and a client that needs certainty MUST verify the addresses an entry names against the chain rather than trust the entry.

#### Scenario: Verifying rather than trusting

- **WHEN** a client needs certainty that an entry describes a real deployment
- **THEN** it confirms the claimed treasury address holds the treasury NFT, instead of relying on the entry alone
