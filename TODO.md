# TODO

Working checklist for DevEx-Hackathon. Tick items as they land; link the OpenSpec
change where one exists.

## Repo hygiene

- [ ] Commit the lockfiles (`on-chain/aiken.lock`, `off-chain/package-lock.json`).
- [ ] Gitignore build artifacts and local noise: `blueprint/plutus.json`,
      `on-chain/plutus.json`, `devnet/logs/`, `devnet/.yaci-devnet.log`,
      `*.history`, `logs/`.

## Tooling gaps

- [ ] Blaster (`formal-methods/`) is a stub: no public binary, `https://example.com/blaster`
      placeholder, `just verify` fails with `blaster: command not found`. Decide:
      drop the role, or replace it with a real verification tool.
- [ ] Decide on `cardano-init --openspec` upstream: whether to file it as an issue/PR
      so generated projects scaffold `openspec/` instead of `spec/`.

## Protocol

- [ ] Replace the gift-card worked example with the real protocol.
- [ ] Write the first OpenSpec proposal (`/openspec-propose "…"`) for that protocol.
- [ ] Move the protocol spec out of prose into `openspec/specs/<capability>/spec.md`
      (Requirements + Scenarios).
