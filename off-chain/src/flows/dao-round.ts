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
  type TxInput,
  type UTxO,
  withdrawal,
} from "@meshsdk/core";

import { bundledBlueprint, findValidator, type Blueprint } from "../contract.js";
import {
  type Account,
  buildWith,
  chainNowMs,
  type ChainProvider,
  landTx,
  NETWORK_ID,
  scriptOutputOf,
  spendableUtxos,
  type Accepted,
  type PartsOrNow,
} from "./chain.js";
import { ALWAYS_TRUE, mintTestToken } from "./fixtures.js";

/**
 * The environment a flow may read a documented override from.
 *
 * The flows never touch `process.env`: a Node driver hands its own environment
 * in (`scripts/lib/devnet.ts` does), and a browser driver hands nothing.
 */
export type EnvLike = Record<string, string | undefined>;

/** hex("stake") - the DAO's staked token name, minted by the fixture policy. */
const STAKE_TOKEN_NAME = "7374616b65";

/** The DAO's thresholds. `execute` is the bar a winning option must clear. */
const THRESHOLDS: ProposalThresholds = {
  create: 100_000n,
  cosign: 50_000n,
  accept: 100_000n,
  vote: 10_000n,
  execute: 200_000n,
};

/** Phase durations on a devnet (POSIX ms): 15 s each, so a round stays minutes-long. */
const DEVNET_PHASES: ProposalTimingConfig = {
  draftLength: 15_000,
  votingLength: 15_000,
  tallyLength: 15_000,
};

/**
 * Phase durations on a public network: days per phase, so a proposal is still
 * open - and still votable - when a judge opens the page days after the deploy.
 * A round is left in `Voting` there rather than driven to its close.
 */
const PUBLIC_PHASES: ProposalTimingConfig = {
  draftLength: 86_400_000,
  votingLength: 259_200_000,
  tallyLength: 86_400_000,
};

/**
 * The demo default: the **smallest phases a full round actually closes in**.
 *
 * The library imposes no floor of its own: `ProposalTimingConfig` is three
 * `Int`s, and no validator checks them (`dao/proposal/{mint,spend}.ak` only
 * ever *adds* them to `start_time`). What bounds them is the ledger, and there
 * is no on-chain rule to read a number off - so this is read off the *flow*,
 * and the flow's own constants are what the numbers have to clear:
 *
 *  - the create transaction's validity upper bound **is** `start_time`, and the
 *    ledger forces that bound to cover the inclusion slot, so a phase's
 *    transactions only fit if the phase window is longer than the block that
 *    lands them (`acceptDraftParts` is valid until `start_time + draft_length`,
 *    `voteParts` until `start_time + draft_length + voting_length`);
 *  - `runPollRound` waits each phase out with `PHASE_SLACK` past its end before
 *    the transaction that crosses it is built.
 *
 * A public network produces a block every ~20 s, so 60 s per phase is the
 * smallest that reliably fits two blocks in every window - and it is exactly
 * what `preprod/delegate.ts` already runs its own preprod round with. Three
 * minutes of phases, plus the waits and eight block confirmations, is a round
 * that finishes in minutes rather than days. A deployment may name its own
 * (`DaoConfig.phases`); this is only what a body that names none gets.
 */
export const DEMO_PHASES: ProposalTimingConfig = {
  draftLength: 60_000,
  votingLength: 60_000,
  tallyLength: 60_000,
};

/**
 * The DAO's phase durations (POSIX ms).
 *
 * One source of truth: `launchDao` writes them into the settings instance's
 * `DaoSettings`, so the proposal validator enforces them, and
 * `openProposalRound`/`runPollRound` read them back off the returned
 * `DaoStack`. They are part of the deployed configuration - the timings are
 * hashed into the settings instance - so changing them changes that hash and
 * everything derived from it. A redeploy, not a migration.
 *
 * The default follows the chain, through the same `INDEXER_URL` seam everything
 * else uses: 15 s per phase on a devnet, days on a public network.
 *
 * `DEMO_PROPOSAL_PHASES_MS` overrides both, as `draft,vote,tally` in ms: a
 * short setting keeps a round inside a test's patience, a long one leaves a
 * proposal open.
 *
 * Note for callers: `runPollRound` *waits each phase out*, so a public-network
 * setting makes it wait days - which is the point of the long window, not a bug
 * to work around. Flows that must finish use `openProposalRound`, which stops
 * once the vote is cast and narrows that round's own transaction validity to
 * `ROUND_VALIDITY_WINDOW_MS`, so a days-long phase still leaves every
 * transaction inside the ledger's forecast horizon.
 */
export function proposalTimings(
  env: EnvLike = {},
  devnet = false,
): ProposalTimingConfig {
  const override = env.DEMO_PROPOSAL_PHASES_MS?.trim();
  if (override !== undefined && override !== "") {
    const [draft, voting, tally] = override
      .split(",")
      .map((part) => Number(part.trim()));
    const ms = [draft, voting, tally];
    if (!ms.every((value) => Number.isFinite(value) && value! > 0)) {
      throw new Error(
        `DEMO_PROPOSAL_PHASES_MS wants three positive millisecond values, ` +
          `"draft,vote,tally" - got ${JSON.stringify(override)}`,
      );
    }
    return { draftLength: draft!, votingLength: voting!, tallyLength: tally! };
  }
  return devnet ? DEVNET_PHASES : PUBLIC_PHASES;
}

/** Milliseconds of slack taken past a phase boundary before acting. */
const PHASE_SLACK = 3_000;

/**
 * Headroom added to a phase wait's own budget, on top of the distance to the
 * phase boundary.
 *
 * `waitUntilChainTimeMs`'s default (two minutes) is sized for the devnet's 15 s
 * phases. Phase lengths are a deployment parameter, so a round with longer ones
 * would wait past that budget and be reported as a stalled devnet while it is
 * simply still inside its own timeline. Each wait is therefore bounded by the
 * distance to its target plus this headroom: a phase that never arrives still
 * fails, and a long one is waited out.
 */
const PHASE_WAIT_HEADROOM_MS = 120_000;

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
export function useValidator(
  name: string,
  params: unknown[],
  blueprint: Blueprint | null = bundledBlueprint,
): PlutusScript {
  if (blueprint === null) {
    throw new Error(
      "No blueprint: run `just -f on-chain/Justfile build` first, or pass the " +
        "compiled one to the flow.",
    );
  }
  return {
    code: applyParamsToScript(
      findValidator(blueprint, name),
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

/** Poll until the chain's own time reaches `targetMs`. */
export async function waitUntilChainTimeMs(
  provider: ChainProvider,
  targetMs: number,
  timeoutMs = 120_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await chainNowMs(provider)) >= targetMs) return;
    await sleep(1_000);
  }
  throw new Error(`the chain did not reach time ${targetMs} within ${timeoutMs}ms`);
}

/** A POSIX-ms timestamp as human-readable evidence. */
export const asDate = (ms: number): string => new Date(ms).toISOString();

/** A UTxO's quantity of `unit`. */
const amountOf = (utxo: UTxO, unit: string): bigint =>
  BigInt(utxo.output.amount.find((a) => a.unit === unit)?.quantity ?? "0");

/** The always-true fixture policy the DAO's staked token is minted under. */
const stakeTokenPolicy = (): string =>
  resolveScriptHash(ALWAYS_TRUE.cbor, "V3");

/** Mint `quantity` of the DAO's staked token to `account` (fixture policy). */
export async function fundStakeToken(
  provider: ChainProvider,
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
  provider: ChainProvider,
  payer: Account,
  scriptHash: string,
  /** The UTxOs to pay from, re-read on every attempt (defaults to the chain). */
  utxos?: () => Promise<UTxO[]>,
): Promise<boolean> {
  try {
    const hash = await landTx(
      provider,
      `register the reward account of ${scriptHash.slice(0, 12)}...`,
      async () =>
        buildWith(
          provider,
          payer,
          certificate.legacyStakeRegistration({
            stake: serializeRewardAddress(scriptHash, true, NETWORK_ID),
          }),
          utxos === undefined
            ? spendableUtxos(await provider.fetchAddressUTxOs(payer.address))
            : await utxos(),
        ),
      [payer],
    );
    return hash.length > 0;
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

/** The timelock the library DAO settings instance is launched with, in ms. */
const DAO_SETTINGS_APPLY_DELAY = 4_000;

/** Everything about the DAO stack that is a pure function of its seed. */
export interface DaoStackParts {
  timings: ProposalTimingConfig;
  stakeTokenUnit: string;
  settings: PlutusScript;
  settingsAddr: string;
  settingsPolicy: string;
  stake: PlutusScript;
  stakeAddr: string;
  proposal: PlutusScript;
  proposalAddr: string;
  proposalPolicy: string;
  vote: PlutusScript;
  voteAddr: string;
}

/**
 * The DAO's scripts and addresses, as a pure function of the settings seed and
 * the admin key. The settings instance is one-shot-seeded, so this is where the
 * stack's identity comes from; everything else (stake, proposal, our vote fork)
 * is parameterized by the instance's own hash.
 *
 * `timings` is the poll's phase lengths, and it is **not** part of that
 * identity: the settings instance's hash depends on its seed, auths and token
 * name, never on the `DaoSettings` value the launch writes into its datum. The
 * default is a placeholder: nothing hashed here depends on it, and every caller
 * that writes the phases into a datum resolves them from its own provider
 * (`launchDao`) or names them outright.
 */
export function daoStackParts(
  seedUtxo: TxInput,
  admin: Credential,
  timings: ProposalTimingConfig = proposalTimings(),
  blueprint: Blueprint | null = bundledBlueprint,
): DaoStackParts {
  const stakePolicy = stakeTokenPolicy();
  const stakeTokenUnit = stakePolicy + STAKE_TOKEN_NAME;

  const settings = settingsScript({
    seedUtxo,
    proposeAuth: admin,
    applyAuth: admin,
    applyDelay: DAO_SETTINGS_APPLY_DELAY,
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
  const vote = useValidator(
    "treasury_vote.spend",
    [
      stakePolicy,
      STAKE_TOKEN_NAME,
      settingsPolicy,
      SETTINGS_TOKEN_NAME,
      CANCEL_CUTOFF,
    ],
    blueprint,
  );

  return {
    timings,
    stakeTokenUnit,
    settings,
    settingsAddr,
    settingsPolicy,
    stake,
    stakeAddr: stakeScriptAddress(stake, NETWORK_ID),
    proposal,
    proposalAddr: proposalScriptAddress(proposal, NETWORK_ID),
    proposalPolicy,
    vote,
    voteAddr: voteScriptAddress(vote, NETWORK_ID),
  };
}

/**
 * Rebuild the DAO stack an earlier deployment launched, from the settings
 * instance recovered off the chain: the seed its launch spent, and the admin
 * key that launched it. The scripts are a pure function of those, so this is
 * byte-for-byte the stack `launchDao` built - and the caller checks the
 * resulting `settingsPolicy` against the instance the chain actually holds.
 */
export function daoStackFrom(p: {
  seedUtxo: TxInput;
  admin: Credential;
  settingsUtxo: UTxO;
  /**
   * The phase lengths the settings instance carries in its own datum. They are
   * **read off the chain**, not defaulted: the proposal validator compares the
   * `timing_config` a round hands it against the settings it reads, so a round
   * run against a rebuilt stack must use the deployed ones (`daoTimingsOf`).
   */
  timings: ProposalTimingConfig;
  /** The compiled blueprint the validators come from (defaults to this build's). */
  blueprint?: Blueprint | null;
}): DaoStack {
  return {
    ...daoStackParts(
      p.seedUtxo,
      p.admin,
      p.timings,
      p.blueprint ?? bundledBlueprint,
    ),
    settingsUtxo: p.settingsUtxo,
    thresholds: THRESHOLDS,
  };
}

/**
 * Deploy the DAO: the settings instance (launched, so thresholds and timings
 * resolve at run time), the stake and proposal validators, and our vote fork.
 */
export async function launchDao(p: {
  provider: ChainProvider;
  payer: Account;
  /** Submit the launch and record its check. */
  accepted: (
    label: string,
    payer: Account,
    parts: PartsOrNow,
    utxos?: () => Promise<UTxO[]>,
    seed?: { utxo: UTxO; what: string },
  ) => Promise<string>;
  /**
   * The UTxOs the launch may spend, read fresh on every attempt. A deployment
   * passes its reserving view here so the launch cannot spend the wallet seed
   * its mint needs later.
   */
  utxos?: () => Promise<UTxO[]>;
  /**
   * The UTxO to launch from, when the caller has already picked one out of a
   * reserving view (and wants the refusal to come from there). Defaults to the
   * payer's first spendable UTxO.
   */
  seed?: UTxO;
  /**
   * The poll phase lengths the settings instance is launched with. They are
   * written into its `DaoSettings` datum - the DAO's `proposal` validator then
   * enforces them - so they are part of the *deployed configuration*: a round
   * that `openProposalRound`/`runPollRound` runs against this stack reads them
   * back off `DaoStack.timings`. Defaults to what the provider states for its
   * network (`ChainProvider.pollPhases`), else the public-network phases.
   */
  timings?: ProposalTimingConfig;
  /** The compiled blueprint the validators come from (defaults to this build's). */
  blueprint?: Blueprint | null;
}): Promise<DaoStack> {
  const { provider, payer, accepted, utxos, seed: chosen } = p;
  // Read from the chain, not the wallet's cache: this is the deployment's first
  // seed, and a stale cache is exactly how a build picks an already-spent UTxO.
  const seed =
    chosen ??
    (utxos === undefined
      ? spendableUtxos(await provider.fetchAddressUTxOs(payer.address))
      : await utxos())[0];
  if (seed === undefined) {
    throw new Error(
      `no UTxO is free to carry the DAO settings seed: ${payer.address} has nothing ` +
        `spendable left, and a seed cannot be swapped for another one (it is a ` +
        `parameter of the script it launches)`,
    );
  }
  const parts = daoStackParts(
    seed.input,
    keyCred(payer),
    p.timings ?? provider.pollPhases ?? proposalTimings(),
    p.blueprint ?? bundledBlueprint,
  );

  const daoSettings: DaoSettings = {
    thresholds: THRESHOLDS,
    timings: parts.timings,
    stakeValidator: resolveScriptHash(parts.stake.code, "V3"),
    proposalValidator: parts.proposalPolicy,
    voteValidator: resolveScriptHash(parts.vote.code, "V3"),
  };
  const hash = await accepted(
    "launch the DAO settings instance (thresholds, timings, sibling hashes)",
    payer,
    launchParts({
      script: parts.settings,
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
    utxos,
    { utxo: seed, what: "DAO settings" },
  );
  const settingsUtxo = await scriptOutputOf(provider, hash, parts.settingsAddr);

  return { ...parts, settingsUtxo, thresholds: THRESHOLDS };
}

/** Create a stake position holding `quantity` of the DAO's staked token. */
async function createPosition(p: {
  provider: ChainProvider;
  dao: DaoStack;
  owner: Account;
  quantity: bigint;
  label: string;
  accepted: Accepted;
}): Promise<UTxO> {
  const seed = spendableUtxos(await p.owner.wallet.getUtxos())[0];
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
    /**
     * The chain clock this closure is built for. Given by a driver that
     * rebuilds (`PartsFor`), so the window is re-derived on every attempt;
     * omitted, the clock is read here.
     */
    nowMs?: number,
  ): Promise<PartEntry[]>;
}

/** The parameters a poll round needs - shared by the two entry points below. */
export interface PollRoundParams {
  provider: ChainProvider;
  dao: DaoStack;
  /** Pays and takes the change for every transaction; proposes and tallies. */
  proposer: Account;
  /** Casts the one vote, with at least `execute` staked. */
  voter: Account;
  /** The poll's immutable `results` list (option 0 is the executed winner). */
  results: string[];
  label: string;
  accepted: Accepted;
  /**
   * How far ahead of the chain's tip the proposal's `start_time` sits, in ms.
   *
   * It becomes the create transaction's validity UPPER bound, which the ledger
   * forces to cover the inclusion slot - so it must clear the tip by more than a
   * block, and `start_time` cannot be backdated. `CREATE_WINDOW_MS` (8 s) is
   * right on a devnet, where the tip is the block just offered and blocks are
   * one slot apart; a public network produces a block every ~20 s and its tip is
   * that old, so a window that short can expire before the create lands. Flows
   * on a public network pass minutes here.
   */
  createWindowMs?: number;
}

/** A poll opened and voted on, still in its `Voting` stage. */
export interface OpenPollRound {
  /** The proposal NFT's name, under the proposal policy. */
  proposalId: string;
  /** The proposal UTxO, mid-`Voting` - the state a demo leaves behind. */
  proposalUtxo: UTxO;
  /** The `Draft` datum the poll was created with (later stages spread it). */
  draftDatum: ProposalDatum;
  /** The datum that UTxO carries (`Draft` -> `Voting`). */
  votingDatum: ProposalDatum;
  /** The cast vote UTxO, under the vote validator. */
  voteUtxo: UTxO;
  /** POSIX ms the voting phase ends; `Tally` is admitted from then on. */
  votingEnd: number;
  /** Which of the poll's `results` the vote chose. */
  votedOption: number;
  /** How much stake the voter staked. */
  voterInStake: bigint;
}

/**
 * How long a round's own transactions stay valid, from "now".
 *
 * A round's transactions take their validity upper bound from the *proposal's*
 * phase lengths (`acceptDraftParts` ends at `start_time + draft_length`,
 * `voteParts` at the end of voting, `tallyParts` at the end of tally), and the
 * on-chain rules ask for no more than `upper <= <phase end>` - a shorter window
 * is equally admissible. Shorter is also *necessary* once a phase is long: the
 * ledger refuses a transaction whose validity bound is past its forecast
 * horizon (`TimeTranslationPastHorizon`), and on a devnet that horizon is
 * minutes away, so a days-long voting phase would make the very round that
 * opens it unsubmittable.
 *
 * Five minutes is many blocks on a public network, and well inside every
 * horizon we have seen (a Yaci devnet's epoch is ten minutes).
 */
const ROUND_VALIDITY_WINDOW_MS = 300_000;

/**
 * Narrow every `validity` upper bound in `parts` to `now + ROUND_VALIDITY_WINDOW_MS`.
 * Lower bounds are left alone: those express a phase that must already have
 * *ended*, and `runPollRound` waits them out on purpose.
 */
function withinHorizon(parts: PartsInput, nowMs: number): PartsInput {
  const until = nowMs + ROUND_VALIDITY_WINDOW_MS;
  return (parts as readonly PartEntry[]).map((part) => {
    if (part === null || part === undefined || part === false) return part;
    if (!("kind" in part) || part.kind !== "validity") return part;
    const entry = part as { until?: number };
    if (entry.until === undefined || entry.until <= until) return part;
    return { ...part, until };
  }) as PartsInput;
}

/**
 * Open a poll and cast one vote: two stake positions -> propose -> accept draft
 * -> vote. The proposal ends in its **`Voting`** stage, with the vote UTxO
 * locked under the vote validator - the first five transactions of
 * `runPollRound`, and exactly the state the demo wants a visitor to find.
 */
export async function openProposalRound(
  p: PollRoundParams,
): Promise<OpenPollRound> {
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
  // bound, which the ledger reports as a slot start - hence the window being a
  // whole number of slots.
  const validFrom = await chainNowMs(provider);
  const startTime = validFrom + (p.createWindowMs ?? CREATE_WINDOW_MS);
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
    // Re-derived per attempt: `landTx` rebuilds around a spent input, and a
    // window captured here would be minutes old by the time a retry submits it.
    (nowMs) =>
      withinHorizon(
        acceptDraftParts({
          script: dao.proposal,
          proposalUtxo,
          datum: draftDatum,
          validFrom: nowMs,
          continuationDatum: votingDatum,
        }),
        nowMs,
      ),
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
    `${p.label}: vote (option ${votedOption}, ${voterInStake} staked, execute >= ${dao.thresholds.execute})`,
    voter,
    (nowMs) =>
      withinHorizon(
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
          validFrom: nowMs,
        }),
        nowMs,
    ),
  );
  const voteUtxo = await scriptOutputOf(provider, voteHash, dao.voteAddr);

  return {
    proposalId,
    proposalUtxo: votingUtxo,
    draftDatum,
    votingDatum,
    voteUtxo,
    votingEnd,
    votedOption,
    voterInStake,
  };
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
export async function runPollRound(p: PollRoundParams): Promise<Poll> {
  const { provider, dao, proposer, voter, accepted } = p;
  const {
    draftDatum,
    votingDatum,
    proposalUtxo: votingUtxo,
    voteUtxo,
    votingEnd,
    votedOption,
    voterInStake,
  } = await openProposalRound(p);

  // Voting -> Tally, then count the vote.
  const endVotingFrom = votingEnd + PHASE_SLACK;
  await waitUntilChainTimeMs(
    provider,
    endVotingFrom,
    endVotingFrom - Date.now() + PHASE_WAIT_HEADROOM_MS,
  );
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
    (nowMs) =>
      endVotingStageParts({
        script: dao.proposal,
        proposalUtxo: votingUtxo,
        datum: votingDatum,
        validFrom: nowMs,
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
    `${p.label}: tally (${voterInStake} staked for option ${votedOption})`,
    proposer,
    (nowMs) =>
      withinHorizon(
        tallyParts({
          script: dao.proposal,
          proposalUtxo: tallyStageUtxo,
          settingsUtxo: dao.settingsUtxo,
          datum: tallyStageDatum,
          validFrom: nowMs,
          continuationDatum: countedDatum,
          voteScript: dao.vote,
          votes: [{ voteUtxo, ownerAddress: voter.address }],
        }),
        nowMs,
      ),
  );
  const tallied = await scriptOutputOf(provider, tallyHash, dao.proposalAddr);

  // The tally window must have closed before an `EndProposal` can land, so wait
  // it out here: the returned closure is ready to submit.
  const tallyEnd = votingEnd + dao.timings.tallyLength;
  const closeFrom = tallyEnd + PHASE_SLACK;
  await waitUntilChainTimeMs(
    provider,
    closeFrom,
    closeFrom - Date.now() + PHASE_WAIT_HEADROOM_MS,
  );

  return {
    tallied,
    datum: countedDatum,
    async closure(effect, extraFor, nowMs) {
      const closureFrom = nowMs ?? (await chainNowMs(provider));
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
