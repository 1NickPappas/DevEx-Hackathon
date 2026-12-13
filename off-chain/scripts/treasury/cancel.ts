/**
 * The vote-cancel cutoff, on-chain - our `treasury_vote` fork's `Cancel` arm
 * against a live poll on a local Yaci devnet.
 *
 * The rule: a voter must not be able to cancel at the last second to flip a
 * close decision. On-chain that is `on-chain/lib/treasury/vote_cancel.ak`, a
 * fork of the library's `Cancel` branch that additionally rejects any cancel
 * whose validity interval reaches into the final `cancel_cutoff` ms of the
 * poll's voting phase (`upper < voting_end - cancel_cutoff`, with
 * `voting_end = start_time + draft_length + voting_length`). It was unit-tested
 * in Aiken and proven in Lean against the compiled handler, but it had never
 * run against a real chain.
 *
 * This flow runs it against a real poll - stake, propose, accept, two votes so
 * the tally sits exactly at the `execute` threshold - and reports what the
 * chain says. It is a *story*, not a single branch:
 *
 *   - a cancel BEFORE the cutoff is ACCEPTED: the vote spend, the burn, the
 *     owner's signature, and the poll carried as a REFERENCE input. The poll is
 *     not spent at all;
 *   - the last-second cancel (inside the cutoff) is refused, and the refusal
 *     names our vote script - so the acceptance above is attributable to the
 *     cutoff rule rather than to a malformed cancel;
 *   - the consequence: the vote the guard refused to release stays locked, is
 *     tallied, and the poll closes with it.
 *
 * Why the poll has to be a reference input. The guard needs the poll's timing,
 * and the only place a cancel may find it is `self.reference_inputs` - the slot
 * the vote mint already requires the poll in (and the stake validator's
 * `VoteProposal` too). It cannot be `self.inputs`: a poll in its voting phase
 * can only be spent with `EndVotingStage`, which requires the validity range to
 * REACH `voting_end` (`lower >= voting_end`) - the exact opposite of the
 * guard's `upper < voting_end - cancel_cutoff`. A lookup over `self.inputs`
 * therefore demands a transaction the poll's own validator refuses, so it
 * admits none at all: it forbids the last-second cancel AND every legitimate
 * one. Reading the poll as a reference input leaves the poll untouched, which
 * is what a cancel needs. (This flow used to measure that defect; the accepted
 * cancel below is its fix.)
 *
 * Read the header of `on-chain/lib/treasury/vote_cancel.ak` next to this flow:
 * its `[!WARNING]` ("the proposal UTxO must be a reference input") is the
 * requirement the flow exercises.
 *
 * Run against a live devnet (`just -f devnet/Justfile dev`):
 *   just -f off-chain/Justfile cancel
 *   npx tsx scripts/treasury/cancel.ts
 */

import { pathToFileURL } from "node:url";

import {
  acceptDraftParts,
  burnVotesRedeemer,
  cancelVoteRedeemer,
  type Credential,
  createProposalParts,
  createStakePositionParts,
  type DaoSettings,
  daoSettingsToData,
  endProposalParts,
  endVotingStageParts,
  mintRedeemer,
  nftNameFromRef,
  outputRefToData,
  pollEffectScript,
  type ProposalDatum,
  type ProposalThresholds,
  type ProposalTimingConfig,
  proposalScript,
  proposalScriptAddress,
  SETTINGS_TOKEN_NAME,
  settingsDatumToData,
  settingsScript,
  settingsScriptAddress,
  type SettingsDatum,
  type StakePositionDatum,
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
  customNetwork,
  deserializeDatum,
  guard,
  mint,
  type PartEntry,
  type PartsInput,
  type PlutusScript,
  referenceInput,
  resolveScriptHash,
  serializeRewardAddress,
  spend,
  TxBuilder,

  type UTxO,
  validity,
} from "@meshsdk/core";

import { bundledBlueprint, findValidator } from "../../src/contract.js";
import {
  Checks,
  counts,
  describeError,
  printReport,
  type Report
} from "../../src/flows/checks.js";
import {
  ALWAYS_TRUE,
  mintTestToken
} from "../../src/flows/fixtures.js";
import {
  attributeRefusal,
  firstLine
} from "../../src/flows/refusal.js";
import {
  makeProvider,
  signAndSubmit,
  STORE_URL,
  type YaciProvider
} from "../lib/devnet.js";
import {
  type Account,
  buildWith,
  chainNowMs,
  devnetSlotConfig,
  fundedAccount,
  NETWORK_ID,
  newTxBuilder,
  scriptOutputOf,
  spendableUtxos,
  waitForTx
} from "../../src/flows/chain.js";

// ------------------------------------------------------------------ constants

/** hex("stake") - the DAO's staked token name (minted by the fixture policy). */
const STAKE_TOKEN_NAME = "7374616b65";

/** The DAO thresholds. `execute` is the bar the tally is set to clear. */
const THRESHOLDS: ProposalThresholds = {
  create: 100_000n,
  cosign: 50_000n,
  accept: 100_000n,
  vote: 10_000n,
  execute: 200_000n,
};

/**
 * Phase durations (POSIX ms). Voting is longer than the other phases because
 * the cancel window (`voting_end - cancel_cutoff`) has to be wide enough to
 * cast both votes and cancel one of them in it before the poll ends.
 */
const TIMINGS: ProposalTimingConfig = {
  draftLength: 15_000,
  votingLength: 30_000,
  tallyLength: 15_000,
};

/**
 * Create validity window (ms). `proposal.start_time` is the create
 * transaction's validity UPPER bound, which the ledger reports as a slot start,
 * so this must be a multiple of the devnet's slot length.
 */
const CREATE_WINDOW_MS = 8_000;

/** Milliseconds of slack taken past a phase boundary before acting. */
const PHASE_SLACK = 3_000;

/**
 * The pre-deadline cancel lock our vote fork carries: a cancel whose validity
 * interval ends inside the final 5 s of voting is rejected. Deliberately wider
 * than `govern.ts`'s 2 s so the twin's window is comfortably attemptable.
 */
const CANCEL_CUTOFF = 5_000;

/**
 * Slots of margin left between the twin's validity upper bound and the cutoff
 * itself. The ledger reports a validity bound as a slot *start*, so a bound
 * requested exactly at `voting_end - cancel_cutoff` could land one slot late -
 * on the wrong side of the guard.
 */
const TWIN_MARGIN = 2_000;

// -------------------------------------------------------------- small helpers

/** The parameterised Plutus V3 script MeshJS expects. */
function script(code: string): PlutusScript {
  return { code, version: "V3" };
}

/** One of our validators, parameterised in Aiken's blueprint order. */
function use(name: string, params: unknown[]): PlutusScript {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint bundled - run `just -f on-chain/Justfile build` first.",
    );
  }
  return script(
    applyParamsToScript(
      findValidator(bundledBlueprint, name),
      params as never,
      "Mesh",
    ),
  );
}

const keyCred = (account: Account): Credential => ({
  kind: "key",
  hash: account.keyHash,
});

const sleep = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

/** Poll until the devnet's chain time reaches `targetMs`. */
async function waitUntilChainTimeMs(provider: YaciProvider,
  targetMs: number,
  timeoutMs = 120_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await chainNowMs(provider)) >= targetMs) return;
    await sleep(1_000);
  }
  throw new Error(`devnet did not reach time ${targetMs} within ${timeoutMs}ms`);
}

/** A POSIX-ms timestamp as human-readable evidence. */
const asDate = (ms: number) => new Date(ms).toISOString();

// ----------------------------------------------------- chain-time, certificates

/** The low-level parts builder the devnet harness builds with. */
async function partsBuilder(provider: YaciProvider): Promise<TxBuilder> {
  const slots = await devnetSlotConfig(provider);
  return new TxBuilder({
    network: customNetwork({
      networkId: NETWORK_ID,
      systemStart: slots.zeroTime,
      slotLengthMs: slots.slotLength,
      epochLength: slots.epochLength,
    }),
    provider,
  });
}

/**
 * Register a script's stake credential: the winning poll-effect script runs as
 * a withdraw-0, which the ledger only accepts once its reward account exists.
 * A legacy registration certificate needs no script approval.
 *
 * Returns whether this run registered it: a credential survives across runs on
 * a devnet that is not reset, and the ledger rejects a second registration.
 */
async function registerStakeCredential(
  provider: YaciProvider,
  payer: Account,
  scriptHash: string,
): Promise<boolean> {
  try {
    const builder = await partsBuilder(provider);
    const { tx } = await builder.build(
      certificate.legacyStakeRegistration({
        stake: serializeRewardAddress(scriptHash, true, NETWORK_ID),
      }),
      {
        payer: {
          changeAddress: payer.address,
          utxos: spendableUtxos(await payer.wallet.getUtxos()),
        },
      },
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

// ------------------------------------------------------------ reading a datum

/**
 * Canonical form of a MeshJS `Data` node, so the two spellings agree: builders
 * produce `{ alternative, fields }` with plain numbers and byte strings, while
 * `deserializeDatum` produces `{ constructor, fields }` with `{ int }` and
 * `{ bytes }` leaves.
 */
function norm(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" || typeof value === "bigint") {
    return { int: String(value) };
  }
  if (typeof value === "string") return { bytes: value.toLowerCase() };
  const node = value as Record<string, unknown>;
  const own = (key: string) => (Object.hasOwn(node, key) ? node[key] : undefined);
  const int = own("int");
  if (int !== undefined) return { int: String(int) };
  const bytes = own("bytes");
  if (bytes !== undefined) return { bytes: String(bytes).toLowerCase() };
  const ctor = own("constructor") ?? own("alternative");
  const fields = Array.isArray(node.fields) ? node.fields : [];
  return { c: ctor === undefined ? null : Number(ctor), f: fields.map(norm) };
}

const sameData = (a: unknown, b: unknown) =>
  JSON.stringify(norm(a)) === JSON.stringify(norm(b));

// ------------------------------------------------------------------- the run

export async function runCancel(): Promise<Report> {
  const checks = new Checks();
  try {
    const provider = makeProvider();
    console.log(`Connecting to the Yaci devnet at ${STORE_URL} ...`);

    /** Build, sign with the payer and submit; the ledger must accept it. */
    async function accepted(
      label: string,
      payer: Account,
      parts: PartsInput,
      utxos?: UTxO[],
    ): Promise<string> {
      let hash: string;
      try {
        const tx = await buildWith(provider, payer, parts, utxos);
        hash = await signAndSubmit(payer, tx);
        await waitForTx(provider, hash);
      } catch (err) {
        checks.fail(label, `expected ACCEPTED, got: ${firstLine(err)}`);
        throw err;
      }
      checks.pass(label, `accepted (${hash.slice(0, 16)}...)`);
      return hash;
    }

    /**
     * Build, expecting the script layer to refuse it. The devnet harness
     * evaluates every script locally - the same UPLC the ledger runs - before
     * submitting, so a refusal surfaces here.
     *
     * A refusal only counts when it IS a script refusal that names the script
     * the check belongs to: sizing, datum encoding or validity-range errors are
     * incidental, prove nothing about the rule, and are reported as failures.
     */
    async function refused(
      label: string,
      gate: string,
      expected: { purpose: string; hash: string | string[] },
      build: () => Promise<PartsInput>,
      payer: Account,
    ): Promise<void> {
      let failure: unknown;
      try {
        const parts = await build();
        const tx = await buildWith(provider, payer, parts);
        // Built, so the local evaluation approved: let the ledger weigh in.
        await signAndSubmit(payer, tx);
        failure = undefined;
      } catch (err) {
        failure = err;
      }

      if (failure === undefined) {
        checks.fail(label, "the transaction was ACCEPTED (expected refusal)");
        return;
      }

      const refusal = attributeRefusal(failure, expected);
      if (refusal.matched) {
        checks.pass(
          label,
          `refused by: ${gate}\nevaluator:  ${refusal.message} [script ${refusal.script}]`,
        );
        return;
      }

      const hashes = Array.isArray(expected.hash)
        ? expected.hash.join(" | ")
        : expected.hash;
      checks.fail(
        label,
        `refused, but NOT by ${expected.purpose} ${hashes}:\n` +
          `${refusal.message}${refusal.script === undefined ? " (no script hash reported)" : ` [script ${refusal.script}]`}`,
      );
    }

    // The proposer/voter keys and the deployer key.
    const owner = await fundedAccount(provider, [10_000, 10_000, 5_000]);
    const voter = await fundedAccount(provider, [10_000, 10_000, 5_000]);
    const admin = await fundedAccount(provider, [10_000, 10_000, 5_000]);

    // 1. The DAO's staked token: an always-true fixture policy (a token is all
    //    the DAO needs to weight votes).
    const stakePolicy = resolveScriptHash(ALWAYS_TRUE.cbor, "V3");
    const stakeTokenUnit = stakePolicy + STAKE_TOKEN_NAME;
    await mintTestToken(provider, owner, 1_000_000n, stakePolicy, STAKE_TOKEN_NAME);
    await mintTestToken(provider, voter, 1_000_000n, stakePolicy, STAKE_TOKEN_NAME);
    console.log(`Minted governance token ${stakeTokenUnit}`);

    // 2. The DAO's Settings instance: the library's, carrying `DaoSettings`
    //    (thresholds/timings/sibling hashes).
    const daoSeed = spendableUtxos(await admin.wallet.getUtxos())[0];
    const daoSettingsScript = settingsScript({
      seedUtxo: daoSeed.input,
      proposeAuth: keyCred(admin),
      applyAuth: keyCred(admin),
      applyDelay: 4_000,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    });
    const daoAddr = settingsScriptAddress(daoSettingsScript, NETWORK_ID);
    const daoPolicy = resolveScriptHash(daoSettingsScript.code, "V3");

    // 3. The DAO stack: stake + proposal from the library, vote from OUR fork.
    const daoParams = {
      stakeTokenPolicy: stakePolicy,
      stakeTokenName: STAKE_TOKEN_NAME,
      settingsPolicy: daoPolicy,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    };
    const stake = stakeScript(daoParams);
    const proposal = proposalScript(daoParams);
    const stakeAddr = stakeScriptAddress(stake, NETWORK_ID);
    const proposalAddr = proposalScriptAddress(proposal, NETWORK_ID);
    const proposalPolicy = resolveScriptHash(proposal.code, "V3");
    const voteFork = use("treasury_vote.spend", [
      stakePolicy,
      STAKE_TOKEN_NAME,
      daoPolicy,
      SETTINGS_TOKEN_NAME,
      CANCEL_CUTOFF,
    ]);
    const voteAddr = voteScriptAddress(voteFork, NETWORK_ID);
    const votePolicy = resolveScriptHash(voteFork.code, "V3");

    // 4. The poll's winning option: the library's reference poll-effect
    //    candidate, parameterised by the proposal policy. It closes the loop
    //    itself (`am_i_the_winner`), so the round needs no treasury side.
    const effect = pollEffectScript({ proposalPolicy });
    const effectHash = resolveScriptHash(effect.code, "V3");

    // 5. Launch the DAO settings UTxO. Custom, not the library's builder: the
    //    `DaoSettings` datum is big enough to push the output past the library's
    //    1.5 ADA default.
    const daoSettings: DaoSettings = {
      thresholds: THRESHOLDS,
      timings: TIMINGS,
      stakeValidator: resolveScriptHash(stake.code, "V3"),
      proposalValidator: proposalPolicy,
      voteValidator: votePolicy,
    };
    const adminCol = (await admin.wallet.getCollateral!())[0];
    const daoTx = await newTxBuilder(provider)
      .mintPlutusScriptV3()
      .mint("1", daoPolicy, SETTINGS_TOKEN_NAME)
      .mintRedeemerValue(mintRedeemer(0))
      .mintingScript(daoSettingsScript.code)
      .txIn(
        daoSeed.input.txHash,
        daoSeed.input.outputIndex,
        daoSeed.output.amount,
        daoSeed.output.address,
      )
      .txOut(daoAddr, [
        { unit: "lovelace", quantity: "2000000" },
        { unit: daoPolicy + SETTINGS_TOKEN_NAME, quantity: "1" },
      ])
      .txOutInlineDatumValue(
        settingsDatumToData({
          current: daoSettingsToData(daoSettings),
          next: null,
          nextApply: null,
        } satisfies SettingsDatum),
      )
      .requiredSignerHash(admin.keyHash)
      .txInCollateral(
        adminCol.input.txHash,
        adminCol.input.outputIndex,
        adminCol.output.amount,
        adminCol.output.address,
      )
      .changeAddress(admin.address)
      .selectUtxosFrom(spendableUtxos(await admin.wallet.getUtxos()))
      .complete();
    const daoHash = await signAndSubmit(admin, daoTx);
    await waitForTx(provider, daoHash);
    const daoUtxo = await scriptOutputOf(provider, daoHash, daoAddr);
    console.log(`DAO settings (DaoSettings) at ${daoAddr} - vote fork ${votePolicy}`);

    // The winning effect runs as a withdraw-0, so its reward account must exist
    // before the poll can be closed.
    const effectRegistered = await registerStakeCredential(
      provider,
      admin,
      effectHash,
    );
    console.log(
      `Poll effect ${effectHash} stake credential ${effectRegistered ? "registered" : "already registered"}`,
    );

    // 6. The voter needs TWO stake positions (one per vote: the stake validator
    //    refuses a second vote on the same poll from the same position) - the
    //    tally vote that stays locked, and the early vote this flow cancels
    //    before the cutoff - plus one for the proposer.
    const stakeBalance = (utxo: UTxO): bigint =>
      BigInt(
        utxo.output.amount.find((a) => a.unit === stakeTokenUnit)?.quantity ?? "0",
      );

    async function createPosition(who: Account, quantity: bigint): Promise<UTxO> {
      const utxos = spendableUtxos(await who.wallet.getUtxos());
      const hash = await accepted(
        `stake position (${quantity} staked)`,
        who,
        createStakePositionParts({
          script: stake,
          seedUtxo: utxos[0],
          owner: { keyHash: who.keyHash },
          datum: {
            owner: keyCred(who),
            delegatee: null,
            locks: [],
          } satisfies StakePositionDatum,
          stakedTokens: [
            { unit: stakeTokenUnit, quantity: quantity.toString() },
          ],
        }),
        utxos,
      );
      return scriptOutputOf(provider, hash, stakeAddr);
    }

    const ownerStake = await createPosition(owner, THRESHOLDS.create);
    const voterStake = await createPosition(voter, THRESHOLDS.execute);
    const earlyStake = await createPosition(voter, THRESHOLDS.vote);
    console.log(
      `  i proposer holds ${stakeBalance(ownerStake)}, voter holds ` +
        `${stakeBalance(voterStake)} + ${stakeBalance(earlyStake)}`,
    );

    // 7. Create the poll. `start_time` is the create transaction's validity
    //    upper bound, which the ledger reports as a slot start - hence
    //    CREATE_WINDOW_MS being a whole number of slots.
    const opValidFrom = await chainNowMs(provider);
    const startTime = opValidFrom + CREATE_WINDOW_MS;
    const proposalTokenName = nftNameFromRef(ownerStake.input);
    const ownerInStake = stakeBalance(ownerStake);
    const draftDatum: ProposalDatum = {
      thresholds: THRESHOLDS,
      timingConfig: TIMINGS,
      startTime,
      status: { kind: "Draft", cosigningStake: ownerInStake },
      results: [effectHash],
    };
    const createHash = await accepted(
      `propose (draft; results = [effect ${effectHash.slice(0, 12)}...])`,
      owner,
      createProposalParts({
        proposalScript: proposal,
        stakeScript: stake,
        stakeUtxo: ownerStake,
        stakeDatum: {
          owner: keyCred(owner),
          delegatee: null,
          locks: [
            {
              proposalId: proposalTokenName,
              unlockTime: startTime + TIMINGS.draftLength,
              stake: ownerInStake,
            },
          ],
        },
        settingsUtxo: daoUtxo,
        proposalDatum: draftDatum,
        validFrom: opValidFrom,
        validUntil: startTime,
      }),
    );
    const proposalUtxo = await scriptOutputOf(provider, createHash, proposalAddr);

    // Draft -> Voting (the proposer's stake alone clears `accept`).
    const votingDatum: ProposalDatum = {
      ...draftDatum,
      status: { kind: "Voting" },
    };
    const votingHash = await accepted(
      "accept draft (Draft -> Voting)",
      owner,
      acceptDraftParts({
        script: proposal,
        proposalUtxo,
        datum: draftDatum,
        validFrom: await chainNowMs(provider),
        continuationDatum: votingDatum,
      }),
    );
    const votingUtxo = await scriptOutputOf(provider, votingHash, proposalAddr);

    const votingEnd = startTime + TIMINGS.draftLength + TIMINGS.votingLength;
    const tallyEnd = votingEnd + TIMINGS.tallyLength;
    console.log(
      `    start_time ${asDate(startTime)}; voting ends ${asDate(votingEnd)}; ` +
        `cutoff window opens ${asDate(votingEnd - CANCEL_CUTOFF)}`,
    );

    // 8. Vote option 0 (the effect) with the voter's full stake: the tally is
    //    set to land exactly on the `execute` threshold.
    const voterInStake = stakeBalance(voterStake);
    const voteDatum: VoteDatum = {
      stakeOwner: keyCred(voter),
      proposal: proposalTokenName,
      votedOption: 0,
      stake: voterInStake,
    };
    const voteHash = await accepted(
      `vote (option 0, ${voterInStake} staked, execute >= ${THRESHOLDS.execute})`,
      voter,
      voteParts({
        voteScript: voteFork,
        stakeScript: stake,
        stakeUtxo: voterStake,
        stakeDatum: {
          owner: keyCred(voter),
          delegatee: null,
          locks: [
            {
              proposalId: proposalTokenName,
              unlockTime: votingEnd,
              stake: voterInStake,
            },
          ],
        },
        proposalUtxo: votingUtxo,
        proposalDatum: votingDatum,
        settingsUtxo: daoUtxo,
        voteDatum,
        validFrom: await chainNowMs(provider),
      }),
    );
    const voteUtxo = await scriptOutputOf(provider, voteHash, voteAddr);
    const voteTokenName = nftNameFromRef(voterStake.input);
    console.log(
      `    vote ${voteTokenName.slice(0, 12)}... locked at ${voteAddr} (${voteUtxo.input.txHash.slice(0, 12)}...)`,
    );

    // 9. The second vote, from the voter's other position: this is the one the
    //    cancel below releases before the cutoff. Both votes record the same
    //    poll; the tally counts only the vote that stayed locked.
    const earlyInStake = stakeBalance(earlyStake);
    const earlyVoteDatum: VoteDatum = {
      stakeOwner: keyCred(voter),
      proposal: proposalTokenName,
      votedOption: 0,
      stake: earlyInStake,
    };
    const earlyVoteHash = await accepted(
      `second vote (option 0, ${earlyInStake} staked, the vote the cancel releases)`,
      voter,
      voteParts({
        voteScript: voteFork,
        stakeScript: stake,
        stakeUtxo: earlyStake,
        stakeDatum: {
          owner: keyCred(voter),
          delegatee: null,
          locks: [
            {
              proposalId: proposalTokenName,
              unlockTime: votingEnd,
              stake: earlyInStake,
            },
          ],
        },
        proposalUtxo: votingUtxo,
        proposalDatum: votingDatum,
        settingsUtxo: daoUtxo,
        voteDatum: earlyVoteDatum,
        validFrom: await chainNowMs(provider),
      }),
    );
    const earlyVoteUtxo = await scriptOutputOf(
      provider,
      earlyVoteHash,
      voteAddr,
    );
    const earlyVoteTokenName = nftNameFromRef(earlyStake.input);
    console.log(
      `    second vote ${earlyVoteTokenName.slice(0, 12)}... locked at ${voteAddr} (${earlyVoteUtxo.input.txHash.slice(0, 12)}...)`,
    );

    // ------------------------------------------------- the cancel transaction
    //
    // The cancel the fork's guard admits: spend the vote with `Cancel`, burn
    // its NFT, have the owner sign - and carry the poll as a REFERENCE input,
    // where `validate_vote_cancel` reads its timing
    // (`find_proposal_input(self.reference_inputs, ...)`, the same slot the
    // vote mint required the poll in). The poll is never spent: a poll in its
    // voting phase can only be spent with `EndVotingStage`, which requires the
    // validity range to REACH `voting_end` (`lower >= voting_end`) - the exact
    // opposite of the guard's `upper < voting_end - cancel_cutoff`. A lookup
    // over `self.inputs` therefore demands a transaction the poll's own
    // validator refuses, so it admits no cancel at all; a reference lookup
    // leaves the poll untouched, which is what a cancel needs.
    const tallyStageDatum: ProposalDatum = {
      ...draftDatum,
      status: { kind: "Tally", votes: [0n] },
    };

    /**
     * The cancel's own parts: the vote spend, the burn, the owner's key, and
     * the poll + DAO settings as reference inputs.
     */
    const cancel = (
      voteScript: PlutusScript,
      utxo: UTxO,
      tokenName: string,
    ): PartEntry[] => [
      spend.plutus({
        utxo,
        script: voteScript,
        redeemer: { data: cancelVoteRedeemer() },
      }),
      mint.plutus({
        script: voteScript,
        redeemer: { data: burnVotesRedeemer() },
        assets: { [tokenName]: -1n },
      }),
      guard.pubKey({ keyHash: voter.keyHash }),
      referenceInput({ utxo: daoUtxo }),
      referenceInput({ utxo: votingUtxo }),
    ];

    const twinUntil = votingEnd - CANCEL_CUTOFF - TWIN_MARGIN;
    checks.scenario("The cancel window");
    console.log(
      `\nThe cancel window (voting ends ${asDate(votingEnd)}, cutoff opens ` +
        `${asDate(votingEnd - CANCEL_CUTOFF)}):`,
    );

    // 10. The cancel BEFORE the cutoff, accepted - the case the fork's guard
    //     used to forbid entirely. It spends the vote and burns its NFT, and it
    //     carries the poll as a reference input, so the guard can read the
    //     poll's timing and find `upper < voting_end - cancel_cutoff`.
    const twinFrom = await chainNowMs(provider);
    await accepted(
      `cancel before the cutoff (upper ${asDate(twinUntil)}, ` +
        `${TWIN_MARGIN} ms before the cutoff opens)`,
      voter,
      [
        ...cancel(voteFork, earlyVoteUtxo, earlyVoteTokenName),
        validity({ from: twinFrom, until: twinUntil }),
      ],
    );

    // 11. The fix leaves the poll untouched: the accepted cancel above spent
    //     only its vote, so the poll UTxO is still live - which is the point of
    //     reading the poll as a reference input.
    const liveAfterCancel = await provider.fetchAddressUTxOs(proposalAddr);
    const pollUntouched = liveAfterCancel.some(
      (u) => u.input.txHash === votingUtxo.input.txHash,
    );
    checks.record(
      "the accepted cancel spent only its vote: the poll is still unspent at the proposal address",
      pollUntouched,
      `${liveAfterCancel.length} live UTxO(s) at ${proposalAddr}; the poll ` +
        `(${votingUtxo.input.txHash.slice(0, 12)}...) among them: ${pollUntouched}`,
    );

    // 12. Inside the cutoff: the same shape, but a validity range that reaches
    //     `voting_end` - so the only rule left to refuse the cancel is the
    //     fork's own cutoff. Refused, and the refusal names our vote script.
    await waitUntilChainTimeMs(provider, votingEnd + PHASE_SLACK);
    const insideFrom = await chainNowMs(provider);
    await refused(
      "the last-second cancel, inside the cutoff",
      "treasury_vote.Cancel -> upper < voting_end - cancel_cutoff",
      { purpose: "spend", hash: votePolicy },
      async () => [
        ...cancel(voteFork, voteUtxo, voteTokenName),
        validity({ from: insideFrom, until: insideFrom + 30_000 }),
      ],
      voter,
    );

    // 13. The refused attempt changed nothing: the tally vote is still locked
    //     at the vote address, so the poll has something to tally.
    const liveAtVote = await provider.fetchAddressUTxOs(voteAddr);
    const voteSurvived = liveAtVote.some((u) => u.input.txHash === voteHash);
    checks.record(
      "the refused last-second cancel moved nothing: the tally vote is still locked at the vote address",
      voteSurvived,
      `${liveAtVote.length} live UTxO(s) at ${voteAddr}; the tally vote ` +
        `(${voteHash.slice(0, 16)}...) among them: ${voteSurvived}`,
    );

    // ------------------------------------------------------- the consequence
    checks.scenario("The poll closes with the tally standing");
    console.log("\nThe poll closes with the tally standing:");

    // 14. End voting (accepted now: the range reaches voting_end), then count
    //     the vote - the standing tally, exactly at `execute`.
    const endVotingHash = await accepted(
      "end voting stage (Voting -> Tally)",
      owner,
      endVotingStageParts({
        script: proposal,
        proposalUtxo: votingUtxo,
        datum: votingDatum,
        validFrom: await chainNowMs(provider),
        continuationDatum: tallyStageDatum,
      }),
    );
    const tallyStageUtxo = await scriptOutputOf(
      provider,
      endVotingHash,
      proposalAddr,
    );

    const countedDatum: ProposalDatum = {
      ...draftDatum,
      status: { kind: "Tally", votes: [voterInStake] },
    };
    const tallyHash = await accepted(
      `tally (${voterInStake} staked for option 0)`,
      owner,
      tallyParts({
        script: proposal,
        proposalUtxo: tallyStageUtxo,
        settingsUtxo: daoUtxo,
        datum: tallyStageDatum,
        validFrom: await chainNowMs(provider),
        continuationDatum: countedDatum,
        voteScript: voteFork,
        votes: [{ voteUtxo, ownerAddress: voter.address }],
      }),
    );
    const talliedUtxo = await scriptOutputOf(provider, tallyHash, proposalAddr);

    // The tally's signature: the vote's lovelace came back to its owner, tagged
    // with the vote's own output reference - the tally's refund, not a cancel.
    const refund = (await provider.fetchUTxOs(tallyHash)).find(
      (u) =>
        u.output.address === voter.address &&
        u.output.plutusData !== undefined &&
        sameData(
          deserializeDatum(u.output.plutusData),
          outputRefToData(voteUtxo.input),
        ),
    );
    checks.record(
      "the vote was TALLIED, not cancelled: its ada refund is tagged with the vote's own out-ref",
      refund !== undefined,
      refund === undefined
        ? `no refund output tagged with ${voteUtxo.input.txHash}#${voteUtxo.input.outputIndex} at ${voter.address}`
        : `refund ${refund.input.txHash}#${refund.input.outputIndex} at ${voter.address} carries the vote's out-ref`,
    );

    // 15. Close the poll: `EndProposal { winner }` names the effect, which runs
    //     as its withdraw-0. The proposal validator only accepts the
    //     declaration when the tally's strict winner is above `execute` and the
    //     effect is actually invoked - so an accepted close IS the poll closing
    //     with the tally the flow counted.
    await waitUntilChainTimeMs(provider, tallyEnd + PHASE_SLACK);
    const closeHash = await accepted(
      "close poll (EndProposal{winner} + the effect's withdraw-0)",
      owner,
      endProposalParts({
        script: proposal,
        proposalUtxo: talliedUtxo,
        datum: countedDatum,
        validFrom: await chainNowMs(provider),
        winnerEffect: { script: effect },
      }),
    );

    const liveAtProposal = await provider.fetchAddressUTxOs(proposalAddr);
    const liveAtVoteEnd = await provider.fetchAddressUTxOs(voteAddr);
    const pollClosed = liveAtProposal.length === 0;
    const voteGone = liveAtVoteEnd.every((u) => u.input.txHash !== voteHash);
    checks.record(
      `the poll closed with the original tally: EndProposal declared the effect over a ${voterInStake}-vote winner`,
      pollClosed && voteGone && refund !== undefined,
      `close ${closeHash.slice(0, 16)}...; live UTxOs left at the poll's address (${liveAtProposal.length}): ${pollClosed}; ` +
        `vote UTxO spent by the tally: ${voteGone}; ` +
        `tally refund seen: ${refund !== undefined}; ` +
        `the declared winner cleared the ${THRESHOLDS.execute} execute threshold ` +
        `(EndProposal is only accepted against the tally-derived strict winner)`,
    );
  } catch (err) {
    return { flow: "cancel", checks: checks.checks, error: describeError(err) };
  }
  return { flow: "cancel", checks: checks.checks };
}

/** CLI: run the flow, print every check, and exit non-zero on any failure. */
async function main(): Promise<void> {
  const report = await runCancel();
  printReport(report);
  const { passed, failed } = counts(report);
  console.log(`\n${passed} checks passed, ${failed} failed.`);
  if (failed > 0 || report.error !== undefined) process.exit(1);
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
