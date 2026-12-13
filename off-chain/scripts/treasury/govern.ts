/**
 * Govern the treasury's bounds on a local Yaci devnet - the on-chain governance
 * loop, end to end.
 *
 * The pitch is "the community owns the money and sets the bounds; operators
 * only move within them". On-chain that composes as:
 *
 *   treasury_bounds_effect   a DAO poll candidate, pinned at deploy time to ONE
 *                            new `TreasurySettings` value
 *   treasury_settings        the terms UTxO the effect queues a change into
 *                            (`current` live, `next` pending)
 *   treasury_vote            our vote fork (the library's vote plus the
 *                            pre-deadline cancel lock)
 *
 * A bounds change is a DAO round: propose (the poll's `results` names the effect
 * script) -> vote -> tally -> close the poll with `EndProposal { winner }` in
 * the SAME transaction as the settings `Propose` that writes
 * `next = Some(expected)`. The effect's withdraw-0 is what satisfies the
 * settings instance's `propose_auth = Script(effect_hash)`, and the same
 * withdraw-0 is what `EndProposal` demands of the winner - one invocation, both
 * gates. The change then waits out the mandatory timelock.
 *
 * The timelock is one minute (`treasury/settings.min_apply_delay`, the floor)
 * and this devnet's chain time tracks wall clock with no time control, so the
 * round waits it out: the settings UTxO is read back OFF THE CHAIN after the
 * `Propose` (it must carry exactly the pinned value with a `next_apply` one
 * delay ahead, `current` untouched), the early `Apply` is refused by the script
 * as the counterpart, and the `Apply` after the wait is executed and read back
 * again to show the new value live with `next` cleared.
 *
 * Run against a live devnet (`just -f devnet/Justfile dev`):
 *   just -f off-chain/Justfile govern
 *   npx tsx scripts/treasury/govern.ts
 */

import { pathToFileURL } from "node:url";

import {
  acceptDraftParts,
  applyParts,
  applyRedeemer,
  authorizationParts,
  type Credential,
  credentialToData,
  createProposalParts,
  createStakePositionParts,
  type DaoSettings,
  daoSettingsToData,
  endProposalParts,
  endVotingStageParts,
  launchParts,
  mintRedeemer,
  nftNameFromRef,
  outputRefToData,
  pollEffectWithdrawalRedeemer,
  proposalScript,
  proposalScriptAddress,
  type ProposalDatum,
  type ProposalThresholds,
  type ProposalTimingConfig,
  proposeParts,
  proposalTiming,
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
  type Data,
  deserializeDatum,
  mConStr0,
  type PartEntry,
  type PartsInput,
  type PlutusScript,
  resolveScriptHash,
  serializeRewardAddress,
  spend,
  TxBuilder,
  type UTxO,
  output,
  validity,
} from "@meshsdk/core";
import { Crypto, deserializeTx } from "@meshsdk/core-cst";

import { bundledBlueprint, findValidator } from "../../src/contract.js";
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

// ------------------------------------------------------------------ constants

/** hex("stake") - the DAO's staked token name (minted by the fixture policy). */
const STAKE_TOKEN_NAME = "7374616b65";

/** The DAO thresholds. `execute` is the bar a winning option must clear. */
const THRESHOLDS: ProposalThresholds = {
  create: 100_000n,
  cosign: 50_000n,
  accept: 100_000n,
  vote: 10_000n,
  execute: 200_000n,
};

/** Phase durations (POSIX ms): 15 s each, so a round stays minutes-long. */
const TIMINGS: ProposalTimingConfig = {
  draftLength: 15_000,
  votingLength: 15_000,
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
 * The timelock the settings datum declares, and the floor
 * `treasury/settings.validate_datum` enforces (60_000 ms, one minute). The
 * `Propose` queues `next_apply = <validity upper bound> + this`, which the round
 * then waits out on chain before applying.
 */
const APPLY_DELAY = 60_000;

/** The community's live terms: a 5% service fee to the operator key. */
const LIVE_RATE_BPS = 500;

/** The value the poll is pinned to: a 2.5% fee to the community key. */
const VOTED_RATE_BPS = 250;

/** A different, admissible value - used for the value-binding rejection. */
const DECOY_RATE_BPS = 100;

/**
 * The ceiling `treasury/settings.validate_datum` allows (`max_fee_bps`, 50%).
 * Used by the fee-terms refusal: the value is admissible, so only the instance's
 * authorization can refuse it.
 */
const CEILING_FEE_BPS = 5_000;

/** The pre-deadline cancel lock our vote fork carries (ms before voting ends). */
const CANCEL_CUTOFF = 2_000;

/** Label of the settings continuation output the redeemers point at. */
const TERMS_OUT = "terms";

/**
 * Ada locked in the terms UTxO. The `Propose` continuation carries the same
 * value but a larger datum (`next = Some(...)`, `next_apply = Some(...)`), so the
 * instance must start well clear of the continuation's min-UTxO - otherwise a
 * would-be script refusal fails earlier on sizing, which proves nothing.
 */
const TERMS_MIN_UTXO = 3_000_000n;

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

/**
 * Our `TreasurySettings` datum: `{ apply_delay, fee: { beneficiary, rate_bps } }`
 * (the same encoding `scripts/treasury/assemble.ts` uses).
 */
function termsData(
  applyDelay: number,
  beneficiary: Credential,
  rateBps: number,
): Data {
  return mConStr0([
    applyDelay,
    mConStr0([credentialToData(beneficiary), rateBps]),
  ]);
}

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
 * Register a script's stake credential. A withdraw-0 from a script is only
 * valid once its reward account exists, so the winning effect must be
 * registered before the `EndProposal` that runs it. A legacy registration
 * certificate needs no script approval.
 *
 * Returns whether this run was the one that registered it: a credential
 * survives across runs on a devnet that is not reset, and the ledger rejects a
 * second registration of the same credential.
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

/** The value inside an `Option`, MeshJS-encoded as `Constr 0 []` | `Constr 0 [v]`. */
function someOf(value: unknown): unknown {
  if (value === null || typeof value !== "object") return undefined;
  const node = value as Record<string, unknown>;
  const ctor = Number(
    Object.hasOwn(node, "constructor") ? node.constructor : node.alternative,
  );
  if (ctor !== 0 || !Array.isArray(node.fields)) return undefined;
  return node.fields.length === 1 ? node.fields[0] : undefined;
}

/** An `Int` node (`{ int }`, a number, or a bigint) as a number. */
function asInt(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (value !== null && typeof value === "object") {
    const node = value as Record<string, unknown>;
    if (Object.hasOwn(node, "int")) return Number(node.int);
  }
  return undefined;
}

/** Decode an inline `SettingsDatum` into `{ current, next, nextApply }`. */
function decodeSettingsDatum(plutusData: string): SettingsDatum {
  const d = deserializeDatum<Record<string, unknown>>(plutusData);
  const fields = Array.isArray(d.fields) ? d.fields : [];
  const ctor = Number(
    Object.hasOwn(d, "constructor") ? d.constructor : d.alternative,
  );
  if (ctor !== 0 || fields.length !== 3) {
    throw new Error("settings datum is not Constr 0 [current, next, next_apply]");
  }
  const next = someOf(fields[1]);
  const nextApply = asInt(someOf(fields[2]));
  return {
    current: fields[0] as Data,
    next: (next ?? null) as Data | null,
    nextApply: nextApply ?? null,
  };
}

/**
 * The key hashes in a signed transaction's vkey witness set - the keys that
 * actually signed it. Printed for the permissionless `Apply`, so "no admin
 * signature" is read off the transaction rather than asserted.
 */
async function signerKeyHashes(tx: string): Promise<string[]> {
  await Crypto.ready();
  const witnesses = deserializeTx(tx).witnessSet().vkeys();
  if (!witnesses) return [];
  return witnesses
    .values()
    .map((witness) =>
      Crypto.Ed25519PublicKey.fromHex(witness.vkey()).hash().hex(),
    );
}

// ------------------------------------------------------------------- the run

export async function runGovern(): Promise<Report> {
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
   * A refusal only counts when it IS a script refusal that names the script the
   * check belongs to: sizing, datum encoding or validity-range errors are
   * incidental, prove nothing about the rule, and are reported as failures.
   */
  async function refused(
    label: string,
    gate: string,
    expected: { purpose: string; hash: string },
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

    checks.fail(
      label,
      `refused, but NOT by ${expected.purpose} ${expected.hash}:\n` +
        `${refusal.message}${refusal.script === undefined ? " (no script hash reported)" : ` [script ${refusal.script}]`}`,
    );
  }

  // The proposer/voter key, the voter key, and the deployer/apply key.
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

  // 2. The DAO's own Settings instance: the library's, carrying `DaoSettings`
  //    (thresholds/timings/sibling hashes). Ours, below, is a second, separate
  //    instance holding the treasury's terms.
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
  let voteFork = use("treasury_vote.spend", [
    stakePolicy,
    STAKE_TOKEN_NAME,
    daoPolicy,
    SETTINGS_TOKEN_NAME,
    CANCEL_CUTOFF,
  ]);
  const voteAddr = voteScriptAddress(voteFork, NETWORK_ID);
  const votePolicy = resolveScriptHash(voteFork.code, "V3");

  // 4. Launch the DAO settings UTxO. Custom, not the library's builder: the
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

  // 5. The bounded-treasury side. Deploy order is linear and converges: the
  //    effect pins only the proposal policy, never the settings instance (whose
  //    hash depends on the effect's). So:
  //      effect (3 params) -> effect hash -> terms instance with
  //      `propose_auth = Script(effect hash)`.
  const liveTerms = termsData(APPLY_DELAY, keyCred(admin), LIVE_RATE_BPS);
  const votedTerms = termsData(APPLY_DELAY, keyCred(owner), VOTED_RATE_BPS);

  const effect = use("treasury_bounds_effect.withdraw", [
    proposalPolicy,
    SETTINGS_TOKEN_NAME,
    votedTerms,
  ]);
  const effectHash = resolveScriptHash(effect.code, "V3");

  // The permissionless apply authorizer (task 3.4): the terms instance's
  // `apply_auth` becomes this script, so a post-delay `Apply` needs no admin
  // key. It takes no settings-policy parameter on purpose - the instance pins
  // `apply_auth = Script(this hash)`, so this hash must be fixed BEFORE the
  // instance is minted (naming the instance here would close the hash cycle
  // 3.1 hit; see `on-chain/lib/treasury/apply.ak`).
  const applyScript = use("treasury_apply.withdraw", [SETTINGS_TOKEN_NAME]);
  const applyAuthHash = resolveScriptHash(applyScript.code, "V3");
  const applyAuth: Credential = { kind: "script", hash: applyAuthHash };
  const applyAuthorizer = {
    scriptCbor: applyScript.code,
    redeemer: mConStr0([]),
  };
  // Its withdraw-0 only runs once the reward account exists, and the terms
  // launch itself presents it (the mint is authorised by `apply_auth`), so it
  // must be registered first.
  const applyRegistered = await registerStakeCredential(
    provider,
    admin,
    applyAuthHash,
  );

  const termsSeed = spendableUtxos(await admin.wallet.getUtxos())[0];
  const termsScript = use("treasury_settings.spend", [
    outputRefToData(termsSeed.input),
    credentialToData({ kind: "script", hash: effectHash }),
    credentialToData(applyAuth),
    SETTINGS_TOKEN_NAME,
  ]);
  const termsAddr = settingsScriptAddress(termsScript, NETWORK_ID);
  const termsPolicy = resolveScriptHash(termsScript.code, "V3");
  if (termsPolicy === daoPolicy) {
    throw new Error("the terms instance collided with the DAO settings instance");
  }

  const termsDatum: SettingsDatum = {
    current: liveTerms,
    next: null,
    nextApply: null,
  };
  const termsHash = await accepted(
    `mint TreasurySettings instance (propose_auth = Script(${effectHash.slice(0, 12)}...))`,
    admin,
    launchParts({
      script: termsScript,
      seedUtxo: termsSeed,
      datum: termsDatum,
      applyAuth,
      authorizer: applyAuthorizer,
      minUtxoLovelace: TERMS_MIN_UTXO,
      networkId: NETWORK_ID,
    }),
  );
  let termsUtxo = await scriptOutputOf(provider, termsHash, termsAddr);
  {
    const readBack = decodeSettingsDatum(termsUtxo.output.plutusData!);
    if (
      !sameData(readBack.current, liveTerms) ||
      readBack.next !== null ||
      readBack.nextApply !== null
    ) {
      throw new Error(
        "the launched terms instance does not carry the live terms\n" +
          `  on chain: ${JSON.stringify(norm(readBack.current)).slice(0, 300)}\n` +
          `  expected: ${JSON.stringify(norm(liveTerms)).slice(0, 300)}`,
      );
    }
  }
  console.log(`TreasurySettings (terms) at ${termsAddr}`);
  console.log(`  treasury_bounds_effect pinned to ${effectHash}`);
  console.log(`  apply_auth = Script(${applyAuthHash}) (treasury_apply, no key)`);

  // The winning effect runs as a withdraw-0, so its reward account must exist.
  const effectRegistered = await registerStakeCredential(provider, admin, effectHash);
  // The foreign-authoriser rejection below presents the fixture script's
  // withdraw-0, so its reward account must exist too.
  const fixtureRegistered = await registerStakeCredential(provider, admin, stakePolicy);
  console.log(
    `Stake credentials: apply ${applyRegistered ? "registered" : "already registered"}, ` +
      `effect ${effectRegistered ? "registered" : "already registered"}, ` +
      `fixture ${fixtureRegistered ? "registered" : "already registered"}`,
  );

  checks.scenario("Unauthorised gates");
  console.log("\nUnauthorised gates (each must be refused, and by what):");

  // 6. A `Propose` with no winning poll. The transaction is otherwise the
  //    authorised shape - the effect's own withdraw-0 satisfies the settings'
  //    `is_authorized` and the queued value is admissible - but no poll closed
  //    naming the effect, so `am_i_the_winner` refuses it.
  await refused(
    "Propose carrying the pinned value, but no winning poll",
    "treasury_bounds_effect.authorizes -> am_i_the_winner (no closed poll names it)",
    { purpose: "withdrawal", hash: effectHash },
    async () =>
      proposeParts({
        script: termsScript,
        settingsUtxo: termsUtxo,
        datum: termsDatum,
        newValue: votedTerms,
        validFrom: await chainNowMs(provider),
        proposeAuth: { kind: "script", hash: effectHash },
        authorizer: {
          scriptCbor: effect.code,
          redeemer: pollEffectWithdrawalRedeemer(),
        },
        applyDelay: APPLY_DELAY,
      }),
    admin,
  );

  // 7. A `Propose` presenting a withdraw-0 that is NOT the effect's credential.
  //    The instance pinned `propose_auth = Script(effect_hash)`, so a
  //    withdrawal from any other script leaves `is_authorized` unsatisfied.
  await refused(
    "Propose carrying the pinned value, authorised by a foreign withdraw-0",
    "treasury_settings.validate_spend -> is_authorized(propose_auth) (the withdrawal is not the effect's)",
    { purpose: "spend", hash: termsPolicy },
    async () =>
      proposeParts({
        script: termsScript,
        settingsUtxo: termsUtxo,
        datum: termsDatum,
        newValue: votedTerms,
        validFrom: await chainNowMs(provider),
        proposeAuth: { kind: "script", hash: stakePolicy },
        authorizer: { scriptCbor: ALWAYS_TRUE.cbor, redeemer: mConStr0([]) },
        applyDelay: APPLY_DELAY,
      }),
    admin,
  );

  // 7b. A `Propose` changing the *fee terms* with no governance behind it: the
  //     fee rate at the ceiling and the beneficiary rotated to the deployer's
  //     own key, signed by that key. The value is admissible - `validate_datum`
  //     accepts it (rate within `max_fee_bps`, well-formed beneficiary), so the
  //     datum predicate cannot be what refuses it. The terms are not
  //     key-mutable: the instance pinned `propose_auth = Script(effect_hash)`,
  //     and a key signature leaves `is_authorized` unsatisfied.
  await refused(
    "Propose raising the service fee to the ceiling and paying it to the deployer's key",
    "treasury_settings.validate_spend -> is_authorized(propose_auth) (a key cannot change the fee terms)",
    { purpose: "spend", hash: termsPolicy },
    async () =>
      proposeParts({
        script: termsScript,
        settingsUtxo: termsUtxo,
        datum: termsDatum,
        newValue: termsData(APPLY_DELAY, keyCred(admin), CEILING_FEE_BPS),
        validFrom: await chainNowMs(provider),
        proposeAuth: keyCred(admin),
        applyDelay: APPLY_DELAY,
      }),
    admin,
  );

  // ------------------------------------------------------------------ a round
  checks.scenario("One authorised round");
  console.log("\nOne authorised round (propose -> vote/tally -> close + Propose):");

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
  console.log(
    `  i proposer holds ${stakeBalance(ownerStake)}, voter holds ${stakeBalance(voterStake)}`,
  );

  // Create the poll. `start_time` is the create transaction's validity upper
  // bound, which the ledger reports as a slot start - hence CREATE_WINDOW_MS
  // being a whole number of slots.
  const opValidFrom = await chainNowMs(provider);
  const startTime = opValidFrom + CREATE_WINDOW_MS;
  const proposalTokenName = nftNameFromRef(ownerStake.input);
  const ownerInStake = stakeBalance(ownerStake);
  const results = [effectHash];
  const draftDatum: ProposalDatum = {
    thresholds: THRESHOLDS,
    timingConfig: TIMINGS,
    startTime,
    status: { kind: "Draft", cosigningStake: ownerInStake },
    results,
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
  console.log(`    start_time ${asDate(startTime)}`);

  // Draft -> Voting (the proposer's stake alone clears `accept`).
  const votingDatum: ProposalDatum = { ...draftDatum, status: { kind: "Voting" } };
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

  // Vote option 0 (the effect) with the voter's full stake.
  const votingEnd = startTime + TIMINGS.draftLength + TIMINGS.votingLength;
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

  // Voting -> Tally, then count the vote.
  await waitUntilChainTimeMs(provider, votingEnd + PHASE_SLACK);
  const tallyStageDatum: ProposalDatum = {
    ...draftDatum,
    status: { kind: "Tally", votes: [0n] },
  };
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

  const tallyEnd = votingEnd + TIMINGS.tallyLength;
  await waitUntilChainTimeMs(provider, tallyEnd + PHASE_SLACK);

  // ------------------------------------------- close the poll + settings Propose
  //
  // One transaction, two governance actions, one shared authorisation: the
  // `EndProposal { winner }` declares the effect, the effect runs as its
  // withdraw-0 (what both the proposal validator and the settings instance
  // demand), and the settings `Propose` writes `next = Some(<value>)`.
  //
  // The `Propose` is authorised with `manual: true`: the library wires nothing
  // because `endProposalParts` already places that very withdraw-0. The
  // `EndProposal` part's own validity is dropped so the single remaining
  // validity range is the `Propose`'s - it carries the finite upper bound the
  // settings validator anchors `next_apply` to.
  checks.scenario("close the poll and settings Propose");
  async function closure(newValue: Data): Promise<{
    parts: PartEntry[];
    validFrom: number;
    timing: { untilMs: number; nextApply: number };
  }> {
    // No offset: the window must CONTAIN the inclusion slot. `tallyEnd + slack`
    // has already been waited out, and the slack exceeds a slot, so the lower
    // bound's slot start still clears the tally deadline for `EndProposal`.
    const validFrom = await chainNowMs(provider);
    const end = endProposalParts({
      script: proposal,
      proposalUtxo: talliedUtxo,
      datum: countedDatum,
      validFrom,
      winnerEffect: { script: effect },
    }).filter((part) => {
      // `PartEntry` also carries `false`/`null`/`undefined` and nested lists;
      // only a `TxPart` has a `kind`, and only `validity` is dropped here.
      if (part === null || part === undefined || part === false) return false;
      return !("kind" in part) || part.kind !== "validity";
    });
    const timing = proposalTiming({ validFrom, applyDelay: APPLY_DELAY });
    const propose = proposeParts({
      script: termsScript,
      settingsUtxo: termsUtxo,
      datum: termsDatum,
      newValue,
      validFrom,
      proposeAuth: { kind: "script", hash: effectHash },
      authorizer: { manual: true },
      applyDelay: APPLY_DELAY,
    });
    return { parts: [...end, ...propose], validFrom, timing };
  }

  // 8. The value-binding. Identical to the authorised closure - poll closed,
  //    effect running, write admissible - except the continuation carries a
  //    value that is NOT the one the effect was pinned to. The effect's
  //    `proposes_expected` refuses it.
  await refused(
    "closing Propose carrying a value other than the pinned expected",
    "treasury_bounds_effect.authorizes -> proposes_expected (continuation.next != pinned expected)",
    { purpose: "withdrawal", hash: effectHash },
    async () =>
      (await closure(termsData(APPLY_DELAY, keyCred(owner), DECOY_RATE_BPS)))
        .parts,
    owner,
  );

  // 9. The authorised closure: the same transaction with the pinned value.
  const authorised = await closure(votedTerms);
  const authorisedHash = await accepted(
    "close poll (EndProposal{winner} + settings Propose, next = pinned)",
    owner,
    authorised.parts,
  );

  // 10. Read the settings UTxO back OFF THE CHAIN. An accepted transaction is
  //     not evidence that the value landed.
  termsUtxo = await scriptOutputOf(provider, authorisedHash, termsAddr);
  const onChain = decodeSettingsDatum(termsUtxo.output.plutusData!);
  const currentUnchanged = sameData(onChain.current, liveTerms);
  const pendingIsVoted = sameData(onChain.next, votedTerms);
  const pendingAhead =
    onChain.nextApply !== null &&
    onChain.nextApply === authorised.timing.nextApply;
  const proposalBurned = (await provider.fetchUTxOs(authorisedHash)).every(
    (u) => u.output.address !== proposalAddr,
  );

  checks.scenario("Read back from the chain - the queued change");
  console.log("\nRead back from the chain (the queued change):");
  console.log(
    `  settings UTxO ${termsUtxo.input.txHash}#${termsUtxo.input.outputIndex} at ${termsAddr}`,
  );
  console.log(`  current  unchanged             : ${currentUnchanged}`);
  console.log(`  next     == pinned expected    : ${pendingIsVoted}`);
  console.log(
    `  next_apply ${asDate(onChain.nextApply ?? 0)} (proposer baked ${asDate(authorised.timing.nextApply)})`,
  );
  console.log(`  proposal NFT burned (closed)   : ${proposalBurned}`);
  checks.record(
    `the community's decision landed in the settings UTxO and is queued behind ${APPLY_DELAY / 1_000}s`,
    currentUnchanged && pendingIsVoted && pendingAhead && proposalBurned,
    `current unchanged: ${currentUnchanged}; next == pinned expected: ${pendingIsVoted}; ` +
      `next_apply: ${asDate(onChain.nextApply ?? 0)} (proposer baked ${asDate(authorised.timing.nextApply)}); ` +
      `proposal NFT burned (closed): ${proposalBurned}`,
  );

  // 11. The `Apply` gate, ahead of the delay. The library's `applyParts` refuses
  //     this client-side; below, the same apply is built by hand so the SCRIPT
  //     refuses it on-chain.
  // The pending value was read back and asserted to be exactly `votedTerms`
  // (step 10), so rebuild that same MeshJS value for the builder: the
  // deserializer's node form is for reading, not for re-encoding.
  checks.scenario("The Apply gate, ahead of the delay");
  const pendingDatum: SettingsDatum = {
    current: votedTerms,
    next: votedTerms,
    nextApply: onChain.nextApply,
  };
  try {
    applyParts({
      script: termsScript,
      settingsUtxo: termsUtxo,
      datum: pendingDatum,
      validFrom: await chainNowMs(provider),
      applyAuth: keyCred(admin),
    });
    console.log("  i applyParts would build the apply (unexpected)");
  } catch (err) {
    console.log(
      `  i the library's applyParts refuses the same apply client-side: "${firstLine(err).slice(0, 110)}"`,
    );
  }
  await refused(
    "Apply before next_apply elapses (the timelock gate)",
    "treasury_settings.validate_spend -> validate_apply (validity lower bound < next_apply)",
    { purpose: "spend", hash: termsPolicy },
    async (): Promise<PartsInput> => [
      // The permissionless authorizer's withdraw-0, exactly as the accepting
      // apply presents it: the refusal below must come from `validate_apply`
      // (the timelock), not from a missing authorisation.
      ...authorizationParts(applyAuth, applyAuthorizer),
      spend.plutus({
        utxo: termsUtxo,
        script: termsScript,
        redeemer: { data: (tx) => applyRedeemer(tx.output(TERMS_OUT)) },
      }),
      output({
        label: TERMS_OUT,
        address: termsUtxo.output.address,
        value: termsUtxo.output.amount,
        datum: {
          type: "inline",
          data: settingsDatumToData({
            current: pendingDatum.next!,
            next: null,
            nextApply: null,
          }),
        },
      }),
      validity({ from: await chainNowMs(provider) }),
    ],
    admin,
  );

  console.log(
    `\nThe queued change opens at ${asDate(onChain.nextApply ?? 0)}; waiting out the timelock on chain ...`,
  );
  const waitStarted = Date.now();
  await waitUntilChainTimeMs(provider, (onChain.nextApply ?? 0) + 1_000, 300_000);
  const waitedMs = Date.now() - waitStarted;

  // 12. The `Apply` after the delay - the counterpart of the gate above. Now
  //     `validFrom >= next_apply`, so the library's own `applyParts` builds it,
  //     and the script accepts: `current := next`, `next`/`next_apply` cleared.
  //
  //     The authorisation is the `treasury_apply` withdraw-0, NOT a key: this
  //     transaction is built and paid for by `owner` (never the admin). Its
  //     signers are read back off the signed transaction and printed, so "no
  //     admin key needed" is evidence rather than a claim.
  const applyTx = await buildWith(
    provider,
    owner,
    applyParts({
      script: termsScript,
      settingsUtxo: termsUtxo,
      datum: pendingDatum,
      validFrom: await chainNowMs(provider),
      applyAuth,
      authorizer: applyAuthorizer,
    }),
  );
  const applySigned = await owner.wallet.signTx(applyTx, true);
  const signers = await signerKeyHashes(applySigned);
  const short = (hash: string) => `${hash.slice(0, 16)}...`;
  // Non-vacuous: the payer's own inputs demand its signature, so an empty (or
  // unparsed) witness set must fail the check rather than pass it. "No key
  // needed" means exactly "the non-admin payer signed and the admin did not".
  const signedByOwner = signers.includes(owner.keyHash);
  const signedByAdmin = signers.includes(admin.keyHash);
  checks.scenario("The post-delay `Apply` needs no key");
  console.log("\nThe post-delay `Apply` needs no key:");
  console.log(`  built and paid by     : owner (${short(owner.keyHash)})`);
  console.log(
    `  tx signers (witnesses): ${signers.map(short).join(", ") || "(none parsed)"}`,
  );
  console.log(
    `  signed by owner       : ${signedByOwner}; admin among signers: ${signedByAdmin}`,
  );
  checks.record(
    "the apply is authorised by the treasury_apply withdraw-0, not the admin key",
    signedByOwner && !signedByAdmin,
    `built and paid by owner (${short(owner.keyHash)}); tx signers: ` +
      `${signers.map(short).join(", ") || "(none parsed)"}; ` +
      `signed by owner: ${signedByOwner}; admin among signers: ${signedByAdmin}`,
  );
  const applyHash = await owner.wallet.submitTx!(applySigned);
  await waitForTx(provider, applyHash);

  const appliedUtxo = await scriptOutputOf(provider, applyHash, termsAddr);
  const applied = decodeSettingsDatum(appliedUtxo.output.plutusData!);
  const nowLive = sameData(applied.current, votedTerms);
  const pendingCleared = applied.next === null && applied.nextApply === null;

  checks.scenario("Read back from the chain - the applied change");
  console.log("\nRead back from the chain (the applied change):");
  console.log(
    `  elapsed wait          : ${(waitedMs / 1_000).toFixed(1)}s (proposer baked ${asDate(authorised.timing.nextApply)})`,
  );
  console.log(
    `  settings UTxO ${appliedUtxo.input.txHash}#${appliedUtxo.input.outputIndex} at ${termsAddr}`,
  );
  console.log(`  current == voted value: ${nowLive}`);
  console.log(`  next cleared          : ${pendingCleared}`);
  checks.record(
    "the queued change became live once the timelock opened",
    nowLive && pendingCleared,
    `elapsed wait: ${(waitedMs / 1_000).toFixed(1)}s; ` +
      `settings UTxO ${appliedUtxo.input.txHash}#${appliedUtxo.input.outputIndex} at ${termsAddr}; ` +
      `current == voted value: ${nowLive}; next cleared: ${pendingCleared}`,
  );
  } catch (err) {
    return { flow: "govern", checks: checks.checks, error: describeError(err) };
  }
  return { flow: "govern", checks: checks.checks };
}

/** CLI: run the flow, print every check, and exit non-zero on any failure. */
async function main(): Promise<void> {
  const report = await runGovern();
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
