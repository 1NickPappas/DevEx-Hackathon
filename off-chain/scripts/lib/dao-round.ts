/**
 * The DAO stack a treasury hangs off, and the poll round that closes one of its
 * proposals.
 *
 * A treasury cannot be deployed without a DAO. Its stake credential is a
 * **script** (`on-chain/lib/treasury/stake.ak`) whose parameters pin the
 * proposal validator's own hash and a fixed delegation effect
 * (`treasury_stake_delegation`), and the only delegation certificate it admits
 * is one a closed poll authorised. So `assemble.ts` (the deployment: the
 * wallet's address needs the stake credential) and `staking.ts` (the delegation
 * proof) need the same stack, and both need the same round - propose -> vote ->
 * tally -> close - to close a poll.
 *
 * This module is that stack and that round. A caller closes the poll with
 * whatever its decision needs: a settings `Propose` (a governed operator-set
 * change) or a stake-delegation certificate. `govern.ts` and `registry.ts` keep
 * their own inline rounds (each deploys settings of its own shape and a
 * different closure); this is the shared implementation for the flows that
 * close a poll on a treasury's deployment, not a refactor of those two.
 *
 * See `openspec/changes/bounded-liquidity-dao` (capabilities `bounded-treasury`,
 * `dao-governance`).
 */

import {
  acceptDraftParts,
  createProposalParts,
  createStakePositionParts,
  type Credential,
  type DaoSettings,
  daoSettingsToData,
  endProposalParts,
  endVotingStageParts,
  launchParts,
  nftNameFromRef,
  proposalScript,
  proposalScriptAddress,
  type ProposalDatum,
  type ProposalThresholds,
  type ProposalTimingConfig,
  SETTINGS_TOKEN_NAME,
  settingsDatumToData,
  settingsScript,
  settingsScriptAddress,
  type SettingsDatum,
  stakeScript,
  stakeScriptAddress,
  tallyParts,
  type VoteDatum,
  voteParts,
  voteScriptAddress,
} from "@contracts-library/meshjs";
import {
  applyParamsToScript,
  certificate,
  mConStr0,
  type PartEntry,
  type PartsInput,
  type PlutusScript,
  resolveScriptHash,
  serializeRewardAddress,
  type UTxO,
  withdrawal,
} from "@meshsdk/core";

import { bundledBlueprint, findValidator } from "../../src/contract.js";
import {
  type Account,
  buildWith,
  chainNowMs,
  NETWORK_ID,
  scriptOutputOf,
  signAndSubmit,
  waitForTx,
  type YaciProvider,
} from "./devnet.js";
import { ALWAYS_TRUE, mintTestToken } from "./fixtures.js";

/** hex("stake") - the DAO's staked token name, minted by the fixture policy. */
export const STAKE_TOKEN_NAME = "7374616b65";

/** The DAO's thresholds. `execute` is the bar a winning option must clear. */
export const THRESHOLDS: ProposalThresholds = {
  create: 100_000n,
  cosign: 50_000n,
  accept: 100_000n,
  vote: 10_000n,
  execute: 200_000n,
};

/** Phase durations (POSIX ms): 15 s each, so a round stays minutes-long. */
export const TIMINGS: ProposalTimingConfig = {
  draftLength: 15_000,
  votingLength: 15_000,
  tallyLength: 15_000,
};

/** Milliseconds of slack taken past a phase boundary before acting. */
const PHASE_SLACK = 3_000;

/** The pre-deadline cancel lock our vote fork carries (ms before voting ends). */
const CANCEL_CUTOFF = 2_000;

/**
 * Create validity window (ms). It becomes the proposal's `start_time`, which the
 * create transaction's validity UPPER bound supplies as a slot start, so it must
 * be a whole number of devnet slots (1000 ms each).
 */
const CREATE_WINDOW_MS = 8_000;

/**
 * Lovelace locked in a settings UTxO. The `DaoSettings` datum is large enough to
 * push the output past the library builder's 1.5 ADA default, so the launch
 * states a floor with headroom.
 */
const SETTINGS_MIN_UTXO = 4_000_000n;

// -------------------------------------------------------------- small helpers

/** One of our validators, parameterised in Aiken's blueprint order. */
export function useValidator(name: string, params: unknown[]): PlutusScript {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint bundled - run `just -f on-chain/Justfile build` first.",
    );
  }
  return {
    code: applyParamsToScript(
      findValidator(bundledBlueprint, name),
      params as never,
      "Mesh",
    ),
    version: "V3",
  };
}

export const keyCred = (account: Account): Credential => ({
  kind: "key",
  hash: account.keyHash,
});

export const scriptCred = (hash: string): Credential => ({
  kind: "script",
  hash,
});

const sleep = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

/** Poll until the devnet's chain time reaches `targetMs`. */
export async function waitUntilChainTimeMs(
  targetMs: number,
  timeoutMs = 120_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await chainNowMs()) >= targetMs) return;
    await sleep(1_000);
  }
  throw new Error(`devnet did not reach time ${targetMs} within ${timeoutMs}ms`);
}

/** A POSIX-ms timestamp as human-readable evidence. */
export const asDate = (ms: number): string => new Date(ms).toISOString();

/** A UTxO's quantity of `unit`. */
export const amountOf = (utxo: UTxO, unit: string): bigint =>
  BigInt(utxo.output.amount.find((a) => a.unit === unit)?.quantity ?? "0");

/** The always-true fixture policy the DAO's staked token is minted under. */
export const stakeTokenPolicy = (): string =>
  resolveScriptHash(ALWAYS_TRUE.cbor, "V3");

/** Mint `quantity` of the DAO's staked token to `account` (fixture policy). */
export async function fundStakeToken(
  provider: YaciProvider,
  account: Account,
  quantity: bigint,
): Promise<void> {
  await mintTestToken(
    provider,
    account,
    quantity,
    stakeTokenPolicy(),
    STAKE_TOKEN_NAME,
  );
}

/**
 * Register a **script** credential's reward account so its withdraw-0 is
 * runnable. The legacy registration certificate (0) needs no script approval,
 * which is why it is used for the poll effects: they carry no `publish` rule of
 * their own. Returns whether this run was the one that registered it - a
 * credential survives across runs on a devnet that is not reset, and the ledger
 * rejects a second registration of the same credential.
 */
export async function registerScriptCredential(
  provider: YaciProvider,
  payer: Account,
  scriptHash: string,
): Promise<boolean> {
  try {
    const tx = await buildWith(
      provider,
      payer,
      certificate.legacyStakeRegistration({
        stake: serializeRewardAddress(scriptHash, true, NETWORK_ID),
      }),
    );
    const hash = await signAndSubmit(payer, tx);
    await waitForTx(provider, hash);
    return true;
  } catch (err) {
    if (String((err as Error)?.message ?? err).includes("StakeKeyRegistered")) {
      return false;
    }
    throw err;
  }
}

/** The reward address of a script stake credential. */
export const rewardAddressOf = (scriptHash: string): string =>
  serializeRewardAddress(scriptHash, true, NETWORK_ID);

/** The stake credential as MeshJS spells it in a certificate. */
const credentialInput = (hash: string) => ({ type: "SCRIPT" as const, value: hash });

/**
 * The `RegisterCredential` certificate for a **script** stake credential,
 * witnessed by that credential's own `publish` handler. Registration is the
 * permissionless half of the stake rule (`accept_registration`), and paying the
 * deposit by certificate is what makes the ledger ask the script at all.
 */
export function stakeRegistrationPart(p: {
  stake: PlutusScript;
  deposit: bigint;
}): PartEntry {
  return certificate.stakeRegistration({
    stake: credentialInput(resolveScriptHash(p.stake.code, p.stake.version)),
    deposit: p.deposit,
    witness: {
      plutus: { code: p.stake.code, version: "V3" },
      redeemer: { data: mConStr0([]) },
    },
  });
}

/**
 * The `DelegateCredential` certificate for a **script** stake credential, again
 * witnessed by its own `publish` handler. The pool is the one the poll
 * committed at `results[1]`; the stake rule reads the target off the poll and
 * refuses any other certificate.
 */
export function delegationCertificate(p: {
  stake: PlutusScript;
  pool: string;
}): PartEntry {
  return certificate.stakeDelegation({
    stake: credentialInput(resolveScriptHash(p.stake.code, p.stake.version)),
    pool: p.pool,
    witness: {
      plutus: { code: p.stake.code, version: "V3" },
      redeemer: { data: mConStr0([]) },
    },
  });
}

/**
 * A zero withdrawal from a script credential: the withdraw-0 convention. The
 * ledger invokes the script's `withdraw` handler for a present, zero-valued
 * withdrawal, which is how the treasury stake rule refuses to act as anyone
 * else's authorization witness.
 */
export function zeroWithdrawal(stake: PlutusScript): PartEntry {
  return withdrawal.plutus({
    script: stake,
    redeemer: { data: mConStr0([]) },
    amount: 0n,
  });
}

// ----------------------------------------------------------------- the stack

export interface DaoStack {
  /** The library `settings` instance carrying `DaoSettings`. */
  settings: PlutusScript;
  settingsAddr: string;
  settingsPolicy: string;
  settingsUtxo: UTxO;
  /** The library's stake and proposal validators. */
  stake: PlutusScript;
  stakeAddr: string;
  proposal: PlutusScript;
  proposalAddr: string;
  proposalPolicy: string;
  /** Our vote fork, carrying the pre-deadline cancel lock. */
  vote: PlutusScript;
  voteAddr: string;
  thresholds: ProposalThresholds;
  timings: ProposalTimingConfig;
  /** The staked-token unit positions are created in. */
  stakeTokenUnit: string;
}

/**
 * Deploy the DAO: the settings instance (launched, so thresholds and timings
 * resolve at run time), the stake and proposal validators, and our vote fork.
 */
export async function launchDao(p: {
  provider: YaciProvider;
  payer: Account;
  /** Submit the launch and record its check. */
  accepted: (label: string, payer: Account, parts: PartsInput) => Promise<string>;
}): Promise<DaoStack> {
  const { provider, payer, accepted } = p;
  const stakePolicy = stakeTokenPolicy();
  const stakeTokenUnit = stakePolicy + STAKE_TOKEN_NAME;

  const seed = (await payer.wallet.getUtxos())[0];
  const settings = settingsScript({
    seedUtxo: seed.input,
    proposeAuth: keyCred(payer),
    applyAuth: keyCred(payer),
    applyDelay: 4_000,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const settingsAddr = settingsScriptAddress(settings, NETWORK_ID);
  const settingsPolicy = resolveScriptHash(settings.code, "V3");

  const params = {
    stakeTokenPolicy: stakePolicy,
    stakeTokenName: STAKE_TOKEN_NAME,
    settingsPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
  const stake = stakeScript(params);
  const proposal = proposalScript(params);
  const proposalPolicy = resolveScriptHash(proposal.code, "V3");
  const vote = useValidator("treasury_vote.spend", [
    stakePolicy,
    STAKE_TOKEN_NAME,
    settingsPolicy,
    SETTINGS_TOKEN_NAME,
    CANCEL_CUTOFF,
  ]);

  const daoSettings: DaoSettings = {
    thresholds: THRESHOLDS,
    timings: TIMINGS,
    stakeValidator: resolveScriptHash(stake.code, "V3"),
    proposalValidator: proposalPolicy,
    voteValidator: resolveScriptHash(vote.code, "V3"),
  };
  const hash = await accepted(
    "launch the DAO settings instance (thresholds, timings, sibling hashes)",
    payer,
    launchParts({
      script: settings,
      seedUtxo: seed,
      datum: {
        current: daoSettingsToData(daoSettings),
        next: null,
        nextApply: null,
      } satisfies SettingsDatum,
      applyAuth: keyCred(payer),
      minUtxoLovelace: SETTINGS_MIN_UTXO,
      networkId: NETWORK_ID,
    }),
  );
  const settingsUtxo = await scriptOutputOf(provider, hash, settingsAddr);

  return {
    settings,
    settingsAddr,
    settingsPolicy,
    settingsUtxo,
    stake,
    stakeAddr: stakeScriptAddress(stake, NETWORK_ID),
    proposal,
    proposalAddr: proposalScriptAddress(proposal, NETWORK_ID),
    proposalPolicy,
    vote,
    voteAddr: voteScriptAddress(vote, NETWORK_ID),
    thresholds: THRESHOLDS,
    timings: TIMINGS,
    stakeTokenUnit,
  };
}

/** Create a stake position holding `quantity` of the DAO's staked token. */
export async function createPosition(p: {
  provider: YaciProvider;
  dao: DaoStack;
  owner: Account;
  quantity: bigint;
  label: string;
  accepted: (label: string, payer: Account, parts: PartsInput) => Promise<string>;
}): Promise<UTxO> {
  const seed = (await p.owner.wallet.getUtxos())[0];
  const hash = await p.accepted(
    p.label,
    p.owner,
    createStakePositionParts({
      script: p.dao.stake,
      seedUtxo: seed,
      owner: { keyHash: p.owner.keyHash },
      datum: { owner: keyCred(p.owner), delegatee: null, locks: [] },
      stakedTokens: [
        { unit: p.dao.stakeTokenUnit, quantity: p.quantity.toString() },
      ],
    }),
  );
  return scriptOutputOf(p.provider, hash, p.dao.stakeAddr);
}

// ----------------------------------------------------------------- the round

export interface Poll {
  /** The poll, in its tally phase: the UTxO the closure spends. */
  tallied: UTxO;
  /** Its datum, carrying the immutable `results` the caller committed to. */
  datum: ProposalDatum;
  /**
   * The closure parts: `EndProposal { winner: effect }` plus the winner's
   * withdraw-0, then `extraFor(validFrom)`. The `EndProposal`'s own validity is
   * dropped so `extraFor`'s parts carry the transaction's single validity range.
   * Ready to submit: the round waits the tally window out before returning.
   */
  closure(
    effect: PlutusScript,
    extraFor: (validFromMs: number) => PartEntry[],
  ): Promise<PartEntry[]>;
}

/**
 * Run one poll round: create (propose) -> accept draft -> vote -> end voting ->
 * tally, waiting out each phase, and return the tallied poll plus its closure.
 *
 * `results` is the poll's immutable commitment. Option 0 is the executable
 * winner, so a delegation poll passes `[delegation_effect, pool]`: the closure
 * names option 0, and the stake credential reads option 1 as the pool
 * (`treasury/stake.authorized_target`).
 */
export async function runPollRound(p: {
  provider: YaciProvider;
  dao: DaoStack;
  /** Pays and takes the change for every transaction; proposes and tallies. */
  proposer: Account;
  /** Casts the one vote, with at least `execute` staked. */
  voter: Account;
  /** The poll's immutable `results` list (option 0 is the executed winner). */
  results: string[];
  label: string;
  accepted: (label: string, payer: Account, parts: PartsInput) => Promise<string>;
}): Promise<Poll> {
  const { provider, dao, proposer, voter, accepted } = p;
  const unit = dao.stakeTokenUnit;

  const openerStake = await createPosition({
    provider,
    dao,
    owner: proposer,
    quantity: dao.thresholds.create,
    label: `${p.label}: stake position (proposer, ${dao.thresholds.create} staked)`,
    accepted,
  });
  const voterStake = await createPosition({
    provider,
    dao,
    owner: voter,
    quantity: dao.thresholds.execute,
    label: `${p.label}: stake position (voter, ${dao.thresholds.execute} staked)`,
    accepted,
  });
  const openerInStake = amountOf(openerStake, unit);
  const voterInStake = amountOf(voterStake, unit);

  // Create the poll. `start_time` is the create transaction's validity upper
  // bound, which the ledger reports as a slot start - hence CREATE_WINDOW_MS
  // being a whole number of slots.
  const validFrom = await chainNowMs();
  const startTime = validFrom + CREATE_WINDOW_MS;
  const proposalId = nftNameFromRef(openerStake.input);
  const draftDatum: ProposalDatum = {
    thresholds: dao.thresholds,
    timingConfig: dao.timings,
    startTime,
    status: { kind: "Draft", cosigningStake: openerInStake },
    results: p.results,
  };
  const createHash = await accepted(
    `${p.label}: propose (results = [${p.results
      .map((r) => r.slice(0, 12))
      .join(", ")}])`,
    proposer,
    createProposalParts({
      proposalScript: dao.proposal,
      stakeScript: dao.stake,
      stakeUtxo: openerStake,
      stakeDatum: {
        owner: keyCred(proposer),
        delegatee: null,
        locks: [
          {
            proposalId,
            unlockTime: startTime + dao.timings.draftLength,
            stake: openerInStake,
          },
        ],
      },
      settingsUtxo: dao.settingsUtxo,
      proposalDatum: draftDatum,
      validFrom,
      validUntil: startTime,
    }),
  );
  const proposalUtxo = await scriptOutputOf(
    provider,
    createHash,
    dao.proposalAddr,
  );

  // Draft -> Voting (the proposer's stake alone clears `accept`).
  const votingDatum: ProposalDatum = {
    ...draftDatum,
    status: { kind: "Voting" },
  };
  const votingHash = await accepted(
    `${p.label}: accept draft (Draft -> Voting)`,
    proposer,
    acceptDraftParts({
      script: dao.proposal,
      proposalUtxo,
      datum: draftDatum,
      validFrom: await chainNowMs(),
      continuationDatum: votingDatum,
    }),
  );
  const votingUtxo = await scriptOutputOf(
    provider,
    votingHash,
    dao.proposalAddr,
  );

  // Vote option 0 (the executable winner) with the voter's full stake.
  const votingEnd =
    startTime + dao.timings.draftLength + dao.timings.votingLength;
  /** Which of the poll's `results` this round votes for. */
  const votedOption = 0;
  const voteDatum: VoteDatum = {
    stakeOwner: keyCred(voter),
    proposal: proposalId,
    votedOption,
    stake: voterInStake,
  };
  const voteHash = await accepted(
    `${p.label}: vote (option 0, ${voterInStake} staked, execute >= ${dao.thresholds.execute})`,
    voter,
    voteParts({
      voteScript: dao.vote,
      stakeScript: dao.stake,
      stakeUtxo: voterStake,
      stakeDatum: {
        owner: keyCred(voter),
        delegatee: null,
        locks: [{ proposalId, unlockTime: votingEnd, stake: voterInStake }],
      },
      proposalUtxo: votingUtxo,
      proposalDatum: votingDatum,
      settingsUtxo: dao.settingsUtxo,
      voteDatum,
      validFrom: await chainNowMs(),
    }),
  );
  const voteUtxo = await scriptOutputOf(provider, voteHash, dao.voteAddr);

  // Voting -> Tally, then count the vote.
  await waitUntilChainTimeMs(votingEnd + PHASE_SLACK);
  // The status carries one count per option, and the validator insists the
  // continuation's list has exactly `length(results)` entries: a poll that
  // committed a delegation (two results) needs two zeroes, not one.
  const tallyZeroes = p.results.map(() => 0n);
  const tallyStageDatum: ProposalDatum = {
    ...draftDatum,
    status: { kind: "Tally", votes: tallyZeroes },
  };
  const endVotingHash = await accepted(
    `${p.label}: end voting stage (Voting -> Tally)`,
    proposer,
    endVotingStageParts({
      script: dao.proposal,
      proposalUtxo: votingUtxo,
      datum: votingDatum,
      validFrom: await chainNowMs(),
      continuationDatum: tallyStageDatum,
    }),
  );
  const tallyStageUtxo = await scriptOutputOf(
    provider,
    endVotingHash,
    dao.proposalAddr,
  );

  const countedDatum: ProposalDatum = {
    ...draftDatum,
    status: {
      kind: "Tally",
      votes: tallyZeroes.map((count, option) =>
        option === votedOption ? count + voterInStake : count,
      ),
    },
  };
  const tallyHash = await accepted(
    `${p.label}: tally (${voterInStake} staked for option 0)`,
    proposer,
    tallyParts({
      script: dao.proposal,
      proposalUtxo: tallyStageUtxo,
      settingsUtxo: dao.settingsUtxo,
      datum: tallyStageDatum,
      validFrom: await chainNowMs(),
      continuationDatum: countedDatum,
      voteScript: dao.vote,
      votes: [{ voteUtxo, ownerAddress: voter.address }],
    }),
  );
  const tallied = await scriptOutputOf(provider, tallyHash, dao.proposalAddr);

  // The tally window must have closed before an `EndProposal` can land, so wait
  // it out here: the returned closure is ready to submit.
  const tallyEnd = votingEnd + dao.timings.tallyLength;
  await waitUntilChainTimeMs(tallyEnd + PHASE_SLACK);

  return {
    tallied,
    datum: countedDatum,
    async closure(effect, extraFor) {
      const closureFrom = await chainNowMs();
      // Drop the `EndProposal`'s own validity: `extraFor`'s parts carry the
      // transaction's single validity range (a `Propose` sets a finite upper
      // bound, and two ranges would contradict).
      const end = endProposalParts({
        script: dao.proposal,
        proposalUtxo: tallied,
        datum: countedDatum,
        validFrom: closureFrom,
        winnerEffect: { script: effect },
      }).filter((part) => {
        if (part === null || part === undefined || part === false) return false;
        return !("kind" in part) || part.kind !== "validity";
      });
      return [...end, ...extraFor(closureFrom)];
    },
  };
}

// ---------------------------------------------------------- the stake credential

/**
 * The fixed delegation effect: a poll candidate pinned only to the proposal
 * validator's hash. It takes no stake hash on purpose - the stake credential
 * pins *its* hash, so it must be deployable first (see
 * `on-chain/lib/treasury/stake_delegation.ak`).
 */
export function delegationEffect(proposalPolicy: string): PlutusScript {
  return useValidator("treasury_stake_delegation.withdraw", [proposalPolicy]);
}

/**
 * The treasury's script stake credential: the stake half of the wallet's
 * address. Its parameters name the wallet's payment script, the wallet NFT, the
 * proposal validator, and the fixed delegation effect.
 */
export function treasuryStakeScript(p: {
  treasuryPaymentHash: string;
  walletTokenName: string;
  proposalPolicy: string;
  delegationEffect: string;
}): PlutusScript {
  return useValidator("treasury_stake.withdraw", [
    p.treasuryPaymentHash,
    p.walletTokenName,
    p.proposalPolicy,
    p.delegationEffect,
  ]);
}
