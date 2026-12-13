/**
 * Deploy the upgradeability registry on a local Yaci devnet and prove that the
 * liquidity adapter resolves through it, end to end.
 *
 * The registry is the module's shape (`contracts_library/upgradeability/
 * registry.ak`): a settings UTxO whose `current` value is a
 * `Map<own_hash, delegate_hash>`, hosted by OUR fork of the library `settings`
 * multivalidator (`treasury_registry_settings`, task 4.5). The fork exists for
 * three things the library validator cannot give:
 *
 *  - its datum predicate **is** `registry.decode_registry` plus "every key is a
 *    28-byte hash", so a governed value no forwarder could decode can never
 *    become `current` (the library's predicate is a stub);
 *  - the timelock is a **deployment parameter** - a registry's `current` is a
 *    bare map with nowhere to carry a delay - floored at `min_apply_delay`
 *    (60_000 ms) and checked at mint, so a governed `Apply` can never shorten
 *    it;
 *  - `Close` is refused in code, so the instance cannot be bricked even if its
 *    `apply_auth` were ever wired to something that would admit a `Close`.
 *
 * The adapter (`treasury_liquidity_adapter.else`, a forced forwarder) is
 * parameterised by the instance's policy + token name, so *its own script hash
 * is a key* in the map and nothing else about it changes when the logic is
 * repointed.
 *
 * What this run proves, in order:
 *
 *  1. **The registry is launched with its map datum** (`adapter -> v1`) by the
 *     fork's mint, and the map is read back off the chain (MeshJS
 *     `readRegistry`), not asserted from what we sent. (The bounds fork,
 *     `treasury_settings`, is also probed: its predicate is `TreasurySettings`-
 *     shaped, so it refuses a registry map - which is why 4.5 added this fork.)
 *
 *  2. **An undecodable governed value never becomes `current`.** A `Propose`
 *     whose `next` is `I(0)` (and one whose map has a 20-byte key) is refused
 *     at the Propose boundary by the fork's predicate - `validate_propose`
 *     calls `validate_datum(next)` before the value is ever queued - so after
 *     the refusal `current` is unchanged and nothing is pending. A normal
 *     forwarder spend still works afterwards.
 *
 *  3. **The deployment floor holds.** A launch whose validator parameter
 *     declares `apply_delay < 60_000` is refused by that instance's mint,
 *     attributed to its policy hash (mint is the only moment a compile-time
 *     parameter can be checked).
 *
 *  4. **Registering the delegate makes the adapter forward to it.** The
 *     adapter mints its state token and a position is spent through it: both
 *     purposes are admitted only while the *registered* delegate's withdraw-0
 *     runs (`forwardMintParts` / `forwardParts` from the library, which check
 *     the authorizer against the registry entry before wiring anything), and
 *     the delegate is a real validating logic: a malformed forwarded item is
 *     refused **by the delegate's script hash**, which a vacuous pass-through
 *     could not do.
 *
 *  5. **An unregistered own-hash is refused on-chain**: a *second* adapter
 *     instance, parameterised by a second registry whose map is empty, spends
 *     its UTxO and `validate_forward`'s lookup finds no entry for its own hash
 *     - the refusal is attributed to that forwarder's script hash. So is a
 *     registered forwarder whose delegate does not run (an *absent* delegate),
 *     attributed to the adapter.
 *
 *  6. **Repointing the registry is a governed, timelocked change** (settings
 *     `Propose` -> wait the deployed `apply_delay` -> permissionless `Apply`)
 *     and it moves nothing: the adapter's position UTxO keeps its reference,
 *     value and datum across the whole change.
 *
 *  7. After the repoint, **the new delegate is the one that must run** (its
 *     withdraw-0 is required, and its schema lands in the position's datum),
 *     while the old delegate and an unrelated script no longer satisfy the
 *     adapter. `Close` is refused - by the fork's code on an instance whose
 *     `apply_auth` is a key, and by `treasury_apply` on the live one.
 *
 *  8. **The DAO authorises a repoint** (task 4.6): a second registry instance
 *     pins `propose_auth = Script(treasury_bounds_effect)` - a deployment
 *     parameter - and the effect is pinned to the exact map the community votes
 *     for. The round (poll -> vote -> tally -> close+Propose -> timelock ->
 *     Apply) installs that map; a `Propose` authorised by anything but the
 *     effect, and an `Apply` ahead of the timelock, are refused and attributed.
 *     A forwarder parameterised by that instance cannot be a key in its own
 *     map (hash cycle: adapter <- registry policy <- effect <- the pinned map
 *     <- adapter), which the last checks state and demonstrate on-chain.
 *
 * The delegate pair is the library's own forced-logic pair
 * (`counter_logic` -> `counter_logic_stepped`), driven by the library's
 * counter builders: it is a reference implementation of what a delegate must
 * do (`delegated_to` + validate every forwarded kind), and its v1 -> v2
 * ("stepped") schema upgrade is exactly the logic upgrade the registry exists
 * to serve. A venue-specific logic is task 7.x work; this flow proves the
 * registry, not the venue.
 *
 * The rounds above are key-authorised (`propose_auth` = the deployer key), which
 * is what makes them fast to reproduce; the round at the end (4.6) is the same
 * settings protocol with `propose_auth = Script(effect)`, `expected =
 * registryToData(newMap)` and a real poll behind it.
 *
 * Run against a live devnet (`just -f devnet/Justfile dev`):
 *   just -f off-chain/Justfile registry
 *   npx tsx scripts/treasury/registry.ts
 */

import { pathToFileURL } from "node:url";

import {
  acceptDraftParts,
  applyParts,
  applyRedeemer,
  authorizationParts,
  closeParts,
  createProposalParts,
  createStakePositionParts,
  type DaoSettings,
  daoSettingsToData,
  type Credential,
  endProposalParts,
  endVotingStageParts,
  mintRedeemer,
  nftNameFromRef,
  proposalScript,
  proposalScriptAddress,
  type ProposalDatum,
  type ProposalThresholds,
  type ProposalTimingConfig,
  settingsDatumToData,
  settingsScript,
  settingsScriptAddress,
  type StakePositionDatum,
  stakeScript,
  stakeScriptAddress,
  tallyParts,
  type VoteDatum,
  voteParts,
  voteScriptAddress,
  credentialToData,
  launchParts,
  opaqueRedeemer,
  outputRefToData,
  proposalTiming,
  proposeParts,
  readRegistry,
  registeredDelegate,
  registryToData,
  type Registry,
  type ScriptAuthorizer,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
} from "@contracts-library/meshjs";
import {
  counterDatumFromUtxo,
  counterDatumToData,
  counterLogicScript,
  counterLogicSteppedScript,
  counterScriptHash,
  forwardMintParts,
  forwardParts,
  steppedCounterDatumToData,
  steppedCounterFromUtxo,
  tickRedeemer,
} from "@contracts-library/meshjs/examples/upgradeability";
import {
  applyParamsToScript,
  certificate,
  customNetwork,
  type Data,
  deserializeDatum,
  mConStr0,
  mint,
  type PartsInput,
  type PlutusScript,
  output,
  referenceInput,
  resolveScriptHash,
  serializePlutusScript,
  serializeRewardAddress,
  spend,
  TxBuilder,
  type UTxO,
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

/**
 * The registry's timelock, passed to the fork as a validator parameter (the
 * datum has nowhere to carry one). `treasury/registry_settings.validate_deployment`
 * floors it at `min_apply_delay` = 60_000 ms *at mint*, so this is also the
 * smallest admissible value - and a launch below it is refused (checked below).
 */
const APPLY_DELAY = 60_000;

/** The propose transaction's validity window (ms); it anchors `next_apply`. */
const PROPOSE_TTL_MS = 15_000;

/** Milliseconds taken past a chain-time boundary before acting. */
const PHASE_SLACK = 3_000;

/**
 * Lovelace carried by the registry UTxO. The `Propose` continuation carries the
 * same value but a larger datum (`next = Some(map)`), so the instance must
 * start clear of the continuation's min-UTxO - otherwise a would-be refusal
 * fails earlier on sizing, which proves nothing.
 */
const REGISTRY_MIN_LOVELACE = 3_000_000n;

/** Lovelace locked in a forwarded position at the adapter's address. */
const POSITION_LOVELACE = 5_000_000n;

/** Lovelace paid to the address of the *unregistered* forwarder. */
const UNREGISTERED_LOVELACE = "5000000";

/**
 * The DAO's staked token, minted by the always-true fixture policy - a token is
 * all the DAO needs to weight votes (same fixtures as `govern.ts`).
 */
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

/** The pre-deadline cancel lock our vote fork carries (ms before voting ends). */
const CANCEL_CUTOFF = 2_000;

/** Label of the DAO-governed registry continuation the redeemers point at. */
const DAO_OUT = "dao-registry";

/**
 * The counter state token the library's forced logic requires a position to
 * carry - hex("counter"), the library's `STATE_TOKEN_NAME`.
 */
const STATE_TOKEN_NAME = "636f756e746572";

// -------------------------------------------------------------- small helpers

/** The parameterised Plutus V3 script MeshJS expects. */
function script(code: string): PlutusScript {
  return { code, version: "V3" };
}

/** One of our validators, parameterised in Aiken's blueprint order. */
function use(name: string, params: unknown[]): PlutusScript {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint bundled - run `just -f onchain/Justfile build` first.",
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
 * A script credential, the reference the builders' authorization parts take.
 */
const scriptCred = (hash: string): Credential => ({ kind: "script", hash });

/** The short form of a 28-byte hash, for logs. */
const short = (hash: string): string => `${hash.slice(0, 12)}...`;

/** A registry map rendered for logs. */
function renderRegistry(registry: Registry): string {
  if (registry.size === 0) return "{} (empty)";
  return [...registry]
    .map(([key, value]) => `${short(key)} -> ${short(value)}`)
    .join(", ");
}

/** A POSIX-ms timestamp as human-readable evidence. */
const asDate = (ms: number) => new Date(ms).toISOString();

const sleep = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

/** Poll until the devnet's chain time reaches `targetMs`. */
async function waitUntilChainTimeMs(provider: YaciProvider,
  targetMs: number,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await chainNowMs(provider)) >= targetMs) return;
    await sleep(1_000);
  }
  throw new Error(`devnet did not reach time ${targetMs} within ${timeoutMs}ms`);
}

/**
 * Register a script's stake credential. A withdraw-0 from a script is only
 * valid once its reward account exists, so every delegate (and the registry's
 * `apply_auth` script) must be registered before it is invoked. A legacy
 * registration certificate needs no script approval.
 *
 * Returns whether this run was the one that registered it: credentials survive
 * across runs on a devnet that is not reset.
 */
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
 * `{ bytes }` leaves. (Same helper as `scripts/treasury/govern.ts`.)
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
 * actually signed it. Printed for the permissionless `Apply`, so "no registry
 * key signed it" is read off the transaction rather than asserted.
 */
async function signerKeyHashes(tx: string): Promise<string[]> {
  await Crypto.ready();
  const witnesses = deserializeTx(tx).witnessSet().vkeys();
  if (!witnesses) return [];
  return witnesses
    .values()
    .map((witness) => Crypto.Ed25519PublicKey.fromHex(witness.vkey()).hash().hex());
}

/**
 * The assets of a UTxO as sorted `unit:quantity` pairs, for comparison: the
 * indexer's address and transaction endpoints hand back the same `amount` with
 * different extra fields, so only the unit and quantity are compared.
 */
const amountKey = (utxo: UTxO): string =>
  JSON.stringify(
    utxo.output.amount.map((a) => `${a.unit}:${a.quantity}`).sort(),
  );

/** `txHash#outputIndex`, the key the ledger names an input by. */
const refKey = (ref: { txHash: string; outputIndex: number }): string =>
  `${ref.txHash.toLowerCase()}#${ref.outputIndex}`;

/**
 * The continuation `counter_logic_stepped` validates: it reads either counter
 * shape (the plain datum as step 1) and writes the `Stepped` one, stepping the
 * count, preserving the owner and tagging the spent reference. The library
 * exports no builder for this shape, so the parts that carry it are built here.
 */
function steppedContinuationFor(utxo: UTxO): Data {
  const state = steppedCounterFromUtxo(utxo);
  return steppedCounterDatumToData({
    count: state.count + state.step,
    owner: state.owner,
    prevInput: {
      txHash: utxo.input.txHash,
      outputIndex: utxo.input.outputIndex,
    },
    step: state.step,
  });
}

// ------------------------------------------------------------------- the run

export async function runRegistry(): Promise<Report> {
  const checks = new Checks();
  try {
  const provider = makeProvider();
  console.log(`Connecting to the Yaci devnet at ${STORE_URL} ...`);

  /**
   * Build, sign with the payer and submit; the ledger must accept it.
   */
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
   * `purpose` is optional because the evaluator labels a *mint* failure
   * differently from a spend or a withdrawal; when given, it is checked too.
   */
  async function refused(
    label: string,
    gate: string,
    expected: { purpose?: string; hash: string | string[] },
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
    const hashes = Array.isArray(expected.hash) ? expected.hash : [expected.hash];
    if (refusal.matched) {
      checks.pass(
        label,
        `refused by: ${gate}\nevaluator:  ${refusal.message} [script ${refusal.script}]`,
      );
      return;
    }

    checks.fail(
      label,
      `refused, but NOT by ${expected.purpose ?? "any purpose"} ${hashes.join(" | ")}:\n` +
        `${refusal.message}${refusal.script === undefined ? " (no script hash reported)" : ` [script ${refusal.script}]`}`,
    );
  }

  /** A check whose evidence is a value read back off the chain. */
  function assert(label: string, held: boolean, detail: string): void {
    checks.record(label, held, detail);
  }

  // The deployer (proposes, pays) and an unrelated payer. The apply is
  // permissionless, so it must not need the deployer's key.
  const admin = await fundedAccount(provider, [
    50_000, 50_000, 20_000, 20_000, 20_000, 5_000, 5_000,
  ]);
  const owner = await fundedAccount(provider, [10_000, 10_000]);
  console.log(
    `admin ${short(admin.keyHash)}, third-party payer ${short(owner.keyHash)}`,
  );

  // ------------------------------- why the registry has a fork of its own
  // The bounds terms instance (task 4.1's `treasury_settings`) is a *different*
  // settings shape: its predicate and timelock cast `current` to
  // `TreasurySettings` (apply_delay + fee). A registry's `current` is a bare
  // map, which that fork refuses - so 4.5 added `treasury_registry_settings`,
  // whose predicate is the registry decoder. The probe keeps that distinction
  // on the record; the rest of the run rides the registry fork.
  checks.scenario("why the registry has a fork of its own");
  console.log("\nTwo settings shapes (the bounds fork refuses a registry map):");

  const forkSeed = spendableUtxos(await admin.wallet.getUtxos())[0];
  const forkScript = use("treasury_settings.spend", [
    outputRefToData(forkSeed.input),
    credentialToData(keyCred(admin)),
    credentialToData(keyCred(admin)),
    SETTINGS_TOKEN_NAME,
  ]);
  const forkPolicy = resolveScriptHash(forkScript.code, "V3");
  // A well-formed registry, so the only thing that can refuse this launch is
  // the fork's own datum predicate.
  const fabricated: Registry = new Map([
    ["aa".repeat(28), "bb".repeat(28)],
  ]);
  await refused(
    "launch a `treasury_settings` (bounds terms) instance with a registry Map datum",
    "treasury/settings.validate_datum -> `expect settings: TreasurySettings = data` (a Map is not TreasurySettings-shaped)",
    { hash: forkPolicy },
    async () =>
      launchParts({
        script: forkScript,
        seedUtxo: forkSeed,
        datum: {
          current: registryToData(fabricated),
          next: null,
          nextApply: null,
        },
        applyAuth: keyCred(admin),
        minUtxoLovelace: REGISTRY_MIN_LOVELACE,
        networkId: NETWORK_ID,
      }),
    admin,
  );

  // The registry is an instance of OUR fork, with `apply_auth` = the
  // permissionless authorizer (as in `govern.ts`), which is a second reason a
  // `Close` can never be authorised (the fork's code refuses it too).
  const applyScript = use("treasury_apply.withdraw", [SETTINGS_TOKEN_NAME]);
  const applyAuthHash = resolveScriptHash(applyScript.code, "V3");
  const applyAuth: Credential = { kind: "script", hash: applyAuthHash };
  const applyAuthorizer: ScriptAuthorizer = {
    scriptCbor: applyScript.code,
    redeemer: mConStr0([]),
  };
  const applyRegistered = await registerStakeCredential(
    provider,
    admin,
    applyAuthHash,
  );
  console.log(
    `  server-side: treasury_registry_settings + apply_auth = Script(${short(applyAuthHash)}) ` +
      `(treasury_apply; registered: ${applyRegistered})`,
  );

  // ------------------------------------------------- 1. the registry instance
  // Our fork's parameters, in Aiken order: the one-shot seed, the two
  // credentials, the deployment timelock (a validator parameter, so it cannot
  // be shortened by a governed `Apply`), then the NFT name. All three handlers
  // are one program, so the same parameters go into each purpose's entry.
  checks.scenario("1. the registry instance");
  const registrySeed = spendableUtxos(await admin.wallet.getUtxos())[0];
  const registryParams = [
    outputRefToData(registrySeed.input),
    credentialToData(keyCred(admin)),
    credentialToData(applyAuth),
    APPLY_DELAY,
    SETTINGS_TOKEN_NAME,
  ];
  const registryScript = use("treasury_registry_settings.spend", registryParams);
  const registryMintScript = use(
    "treasury_registry_settings.mint",
    registryParams,
  );
  const registryAddr = serializePlutusScript(
    registryScript,
    undefined,
    NETWORK_ID,
  ).address;
  const registryPolicy = resolveScriptHash(registryScript.code, "V3");

  // Everything the registry's map names is known before the instance exists:
  // the instance's own hash depends on its parameters (never on its datum),
  // and the adapter's hash depends on the instance's policy, so both are fixed
  // ahead of the launch - no hash cycle.
  const adapter = use("treasury_liquidity_adapter.else", [
    registryPolicy,
    SETTINGS_TOKEN_NAME,
  ]);
  const adapterAddr = serializePlutusScript(adapter, undefined, NETWORK_ID).address;
  const adapterHash = resolveScriptHash(adapter.code, "V3");

  const refs = {
    settingsPolicy: registryPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
  const logicV1 = counterLogicScript(refs);
  const logicV2 = counterLogicSteppedScript(refs);
  const logicV1Hash = counterScriptHash(logicV1);
  const logicV2Hash = counterScriptHash(logicV2);

  const launched: Registry = new Map([[adapterHash, logicV1Hash]]);
  console.log(
    `\nThe registry (treasury_registry_settings at ${registryAddr}, policy ${short(registryPolicy)}):`,
  );
  console.log(`  adapter (key)              : ${adapterHash} at ${adapterAddr}`);
  console.log(`  registered delegate (value): ${logicV1Hash} (counter_logic / v1)`);
  console.log(`  reserve delegate           : ${logicV2Hash} (counter_logic_stepped / v2)`);

  const registryHash = await accepted(
    "launch the registry with its map datum (current = { adapter -> v1 })",
    admin,
    launchParts({
      script: registryMintScript,
      seedUtxo: registrySeed,
      datum: {
        current: registryToData(launched),
        next: null,
        nextApply: null,
      },
      applyAuth,
      authorizer: applyAuthorizer,
      minUtxoLovelace: REGISTRY_MIN_LOVELACE,
      networkId: NETWORK_ID,
    }),
  );
  let registryUtxo = await scriptOutputOf(provider, registryHash, registryAddr);
  {
    const readBack = readRegistry(registryUtxo);
    const resolves = registeredDelegate(registryUtxo, adapterHash);
    assert(
      "the launched registry carries the map datum, read back off the chain",
      readBack.size === 1 && readBack.get(adapterHash) === logicV1Hash,
      `readRegistry(${refKey(registryUtxo.input)}) = { ${renderRegistry(readBack)} }; ` +
        `registeredDelegate(adapter) = ${short(resolves)}`,
    );
  }

  // ------------------------- 2. an undecodable governed value never lands
  checks.scenario("2. an undecodable governed value never lands");
  console.log(
    "\nThe fork's predicate: a value no forwarder could decode must never become `current`:",
  );

  // `validate_propose` calls the fork's `validate_datum` on the *proposed*
  // value, so an undecodable value is refused before it is ever queued: the
  // `Apply` path is unreachable because there is nothing pending to apply.
  const liveDatum: SettingsDatum = {
    current: registryToData(launched),
    next: null,
    nextApply: null,
  };
  await refused(
    "Propose a `next` value that is not a map at all (`I(0)`)",
    "treasury_registry_settings.validate_spend -> validate_propose -> validate_datum(next) (the predicate is registry.decode_registry)",
    { purpose: "spend", hash: registryPolicy },
    async () =>
      proposeParts({
        script: registryScript,
        settingsUtxo: registryUtxo,
        datum: liveDatum,
        newValue: 0, // MeshJS encodes a bare number as `I(0)`: not a map
        validFrom: await chainNowMs(provider),
        proposeAuth: keyCred(admin),
        applyDelay: APPLY_DELAY,
      }),
    admin,
  );
  await refused(
    "Propose a map whose key is 20 bytes, not a 28-byte validator hash",
    "treasury_registry_settings.validate_datum -> list.all(dict.keys(map), key.length == 28)",
    { purpose: "spend", hash: registryPolicy },
    async () =>
      proposeParts({
        script: registryScript,
        settingsUtxo: registryUtxo,
        datum: liveDatum,
        newValue: registryToData(
          new Map([["ab".repeat(20), "cd".repeat(28)]]),
        ),
        validFrom: await chainNowMs(provider),
        proposeAuth: keyCred(admin),
        applyDelay: APPLY_DELAY,
      }),
    admin,
  );
  {
    const after = readRegistry(registryUtxo);
    const pending = decodeSettingsDatum(registryUtxo.output.plutusData!);
    assert(
      "refused before queueing: current unchanged and nothing pending, so no Apply could install it",
      after.get(adapterHash) === logicV1Hash &&
        pending.next === null &&
        pending.nextApply === null,
      `readRegistry = { ${renderRegistry(after)} }; next = ` +
        (pending.next === null ? "None" : "Some") +
        ` (both Proposes were refused, so there is nothing for an Apply to install)`,
    );
  }

  // ------------------------------ 3. the deployment floor is enforced at mint
  checks.scenario("3. the deployment floor is enforced at mint");
  const floorSeed = spendableUtxos(await admin.wallet.getUtxos())[0];
  const floorParams = [
    outputRefToData(floorSeed.input),
    credentialToData(keyCred(admin)),
    credentialToData(keyCred(admin)),
    APPLY_DELAY - 30_000,
    SETTINGS_TOKEN_NAME,
  ];
  const floorScript = use("treasury_registry_settings.mint", floorParams);
  const floorPolicy = resolveScriptHash(floorScript.code, "V3");
  await refused(
    "deploy a registry declaring a 30_000 ms timelock (below min_apply_delay)",
    "treasury/registry_settings.validate_deployment (mint: the only moment a compile-time parameter can be checked)",
    { purpose: "mint", hash: floorPolicy },
    async () =>
      launchParts({
        script: floorScript,
        seedUtxo: floorSeed,
        datum: {
          current: registryToData(new Map()),
          next: null,
          nextApply: null,
        },
        applyAuth: keyCred(admin),
        minUtxoLovelace: REGISTRY_MIN_LOVELACE,
        networkId: NETWORK_ID,
      }),
    admin,
  );

  // ------------------------------------------------ the delegates must be able
  // to run as withdraw-0 at all
  checks.scenario("the delegates must be able to run as withdraw-0 at all");
  const logicV1Registered = await registerStakeCredential(
    provider,
    admin,
    logicV1Hash,
  );
  const logicV2Registered = await registerStakeCredential(
    provider,
    admin,
    logicV2Hash,
  );
  const fixtureHash = ALWAYS_TRUE.hash;
  const fixtureRegistered = await registerStakeCredential(
    provider,
    admin,
    fixtureHash,
  );
  const v1Authorizer: ScriptAuthorizer = {
    scriptCbor: logicV1.code,
    redeemer: opaqueRedeemer(),
  };
  const v2Authorizer: ScriptAuthorizer = {
    scriptCbor: logicV2.code,
    redeemer: opaqueRedeemer(),
  };
  console.log(
    `\nStake credentials registered: v1 ${logicV1Registered}, v2 ${logicV2Registered}, ` +
      `fixture ${fixtureRegistered}`,
  );

  // ----------------------------- 3. the adapter forwards to the registered logic
  checks.scenario("the adapter forwards to the registered logic");
  console.log("\nRegistration: the adapter forwards to its registered delegate:");

  const genesisHash = await accepted(
    "adapter mints its state token (genesis) - the registered delegate must run",
    admin,
    forwardMintParts({
      forwarderScript: adapter,
      logicAuthorizer: v1Authorizer,
      settingsUtxo: registryUtxo,
      owner: keyCred(admin),
      lovelace: POSITION_LOVELACE,
      networkId: NETWORK_ID,
    }),
  );
  let position = await scriptOutputOf(provider, genesisHash, adapterAddr);
  {
    const datum = counterDatumFromUtxo(position);
    assert(
      "the forwarded genesis landed: a fresh position at the adapter's address",
      datum.count === 0 && datum.prevInput === null,
      `position ${refKey(position.input)} carries ${amountKey(position)} with count 0`,
    );
  }

  // The same shape, but with a non-fresh datum: the adapter still admits it
  // (its registered delegate runs as a withdraw-0), and the *delegate* refuses
  // it. A vacuous pass-through could not refuse anything.
  await refused(
    "forwarded genesis with a non-fresh counter datum",
    "the registered delegate (counter_logic) -> validate_counter_genesis (count must be 0, prev_input None)",
    { purpose: "withdrawal", hash: logicV1Hash },
    async (): Promise<PartsInput> => [
      ...authorizationParts(scriptCred(logicV1Hash), v1Authorizer),
      referenceInput({ utxo: registryUtxo }),
      mint.plutus({
        script: adapter,
        redeemer: { data: opaqueRedeemer() },
        assets: { [STATE_TOKEN_NAME]: 1n },
      }),
      output({
        address: adapterAddr,
        value: {
          lovelace: POSITION_LOVELACE,
          [adapterHash + STATE_TOKEN_NAME]: 1n,
        },
        datum: {
          type: "inline",
          data: counterDatumToData({
            count: 1,
            owner: keyCred(admin),
            prevInput: null,
          }),
        },
      }),
    ],
    admin,
  );

  const spentAt = refKey(position.input);
  const tickHash = await accepted(
    "a normal forwarded spend still works (the registered delegate must run)",
    admin,
    forwardParts({
      forwarderScript: adapter,
      logicAuthorizer: v1Authorizer,
      forwarderUtxo: position,
      settingsUtxo: registryUtxo,
    }),
  );
  position = await scriptOutputOf(provider, tickHash, adapterAddr);
  const ticked = counterDatumFromUtxo(position);
  const tickedFrom = ticked.prevInput === null ? "(none)" : refKey(ticked.prevInput);
  assert(
    "the tick landed the shape the delegate validates (count + 1, prev_input = the spent position)",
    ticked.count === 1 && tickedFrom === spentAt,
    `position ${refKey(position.input)} now carries count ${ticked.count}, prev_input ${tickedFrom}`,
  );

  // A tick whose continuation is NOT `count + 1`: the adapter admits it, the
  // delegate refuses it - attributed to the delegate's script hash.
  const malformed = ([
    ...authorizationParts(scriptCred(logicV1Hash), v1Authorizer),
    referenceInput({ utxo: registryUtxo }),
    spend.plutus({
      utxo: position,
      script: adapter,
      redeemer: { data: tickRedeemer() },
    }),
    output({
      address: adapterAddr,
      value: position.output.amount,
      datum: {
        type: "inline",
        data: counterDatumToData({
          count: ticked.count + 2,
          owner: ticked.owner,
          prevInput: {
            txHash: position.input.txHash,
            outputIndex: position.input.outputIndex,
          },
        }),
      },
    }),
  ] as unknown as PartsInput);
  await refused(
    "forwarded tick whose continuation skips a count",
    "the registered delegate (counter_logic) -> validate_counter_tick (continuation must add exactly 1)",
    { purpose: "withdrawal", hash: logicV1Hash },
    async () => malformed,
    admin,
  );

  // ----------------------------------- 4. unregistered own-hash / absent delegate
  checks.scenario("unregistered own-hash / absent delegate");
  console.log("\nThe adapter's gates (each must be refused, and by what):");

  // A forwarder's own hash must be IN the registry it reads. This second
  // registry is another instance of our fork with an empty map (the predicate
  // admits an empty map on purpose: a registry is born empty), and a second
  // adapter instance is parameterised by it - so its own hash is absent from
  // the ONLY registry it can read (its own), and `validate_forward`'s lookup
  // finds nothing. (Our adapter's compiled program is byte-identical to the
  // library's `counter_forwarder`, so a second *instance* is the only way to
  // hold a forwarder whose own hash a registry does not map.) This instance
  // also has `apply_auth = key`, which is what makes the `Close` probe below
  // unambiguous: the fork's own code is the only thing that can refuse it.
  const registry2Seed = spendableUtxos(await admin.wallet.getUtxos())[0];
  const registry2Params = [
    outputRefToData(registry2Seed.input),
    credentialToData(keyCred(admin)),
    credentialToData(keyCred(admin)),
    APPLY_DELAY,
    SETTINGS_TOKEN_NAME,
  ];
  const registry2Script = use("treasury_registry_settings.spend", registry2Params);
  const registry2MintScript = use(
    "treasury_registry_settings.mint",
    registry2Params,
  );
  const registry2Addr = serializePlutusScript(
    registry2Script,
    undefined,
    NETWORK_ID,
  ).address;
  const registry2Policy = resolveScriptHash(registry2Script.code, "V3");
  const adapter2 = use("treasury_liquidity_adapter.else", [
    registry2Policy,
    SETTINGS_TOKEN_NAME,
  ]);
  const adapter2Addr = serializePlutusScript(
    adapter2,
    undefined,
    NETWORK_ID,
  ).address;
  const adapter2Hash = resolveScriptHash(adapter2.code, "V3");
  const emptyRegistry: Registry = new Map();
  const registry2Hash = await accepted(
    "launch a second registry whose map is empty (nothing maps the second adapter)",
    admin,
    launchParts({
      script: registry2MintScript,
      seedUtxo: registry2Seed,
      datum: {
        current: registryToData(emptyRegistry),
        next: null,
        nextApply: null,
      },
      applyAuth: keyCred(admin),
      minUtxoLovelace: REGISTRY_MIN_LOVELACE,
      networkId: NETWORK_ID,
    }),
  );
  const registry2Utxo = await scriptOutputOf(
    provider,
    registry2Hash,
    registry2Addr,
  );
  console.log(
    `  second registry ${registry2Addr} maps nothing; second adapter (own hash ${short(adapter2Hash)}) at ${adapter2Addr}`,
  );
  assert(
    "the second registry is empty and neither registry maps the second adapter's own hash",
    readRegistry(registry2Utxo).size === 0 &&
      !readRegistry(registry2Utxo).has(adapter2Hash) &&
      !readRegistry(registryUtxo).has(adapter2Hash),
    `readRegistry(second) = ${renderRegistry(readRegistry(registry2Utxo))}; ` +
      `readRegistry(first) = { ${renderRegistry(readRegistry(registryUtxo))} }`,
  );

  const fundedHash = await accepted(
    "fund the address of a forwarder whose own hash is NOT in its registry",
    admin,
    [
      output({
        address: adapter2Addr,
        value: [{ unit: "lovelace", quantity: UNREGISTERED_LOVELACE }],
      }),
    ] as unknown as PartsInput,
  );
  const unregisteredUtxo = await scriptOutputOf(
    provider,
    fundedHash,
    adapter2Addr,
  );
  await refused(
    "spend through a forwarder whose own hash its registry does not map",
    "forward.validate_forward -> registry.lookup (the map has no entry for this own hash: the entry check aborts before the invocation check)",
    { purpose: "spend", hash: adapter2Hash },
    async (): Promise<PartsInput> => [
      referenceInput({ utxo: registry2Utxo }),
      spend.plutus({
        utxo: unregisteredUtxo,
        script: adapter2,
        redeemer: { data: opaqueRedeemer() },
      }),
      output({
        address: adapter2Addr,
        value: unregisteredUtxo.output.amount,
      }),
    ],
    admin,
  );

  // `Close` is refused by the fork's code, not only by the authorizer: this
  // instance's `apply_auth` is a key, so the library's `validate_close` would
  // have been satisfied by a signature - the fork's `Close -> fail` is the only
  // thing standing in the way, and it is attributed to the fork's policy.
  await refused(
    "Close a registry instance whose apply_auth is a key (the fork's code must refuse)",
    "treasury/registry_settings.validate_spend -> `Close -> fail`",
    { hash: registry2Policy },
    async () =>
      closeParts({
        script: registry2Script,
        settingsUtxo: registry2Utxo,
        applyAuth: keyCred(admin),
      }),
    admin,
  );

  // The registry DOES map the adapter, but the mapped delegate does not run:
  // `delegate_invoked` returns False.
  await refused(
    "spend the position through the adapter with no delegate withdraw-0 (absent delegate)",
    "treasury_liquidity_adapter -> validate_forward -> delegate_invoked (the registered delegate does not run)",
    { purpose: "spend", hash: adapterHash },
    async (): Promise<PartsInput> => [
      referenceInput({ utxo: registryUtxo }),
      spend.plutus({
        utxo: position,
        script: adapter,
        redeemer: { data: opaqueRedeemer() },
      }),
      output({
        address: adapterAddr,
        value: position.output.amount,
        datum: {
          type: "inline",
          data: counterDatumToData({
            count: ticked.count + 1,
            owner: ticked.owner,
            prevInput: {
              txHash: position.input.txHash,
              outputIndex: position.input.outputIndex,
            },
          }),
        },
      }),
    ],
    admin,
  );

  // The registry must never be brickable: closing it burns its one-shot NFT
  // for good. Two independent gates refuse it - the fork's code
  // (`Close -> fail`) and `apply_auth = treasury_apply`, whose `authorizes`
  // casts the settled settings redeemer to `Apply`. Both fail in this
  // transaction and the evaluator names one of them, so either attribution is
  // evidence that a `Close` cannot happen.
  await refused(
    "Close the live registry instance (burns its NFT; must be impossible)",
    "treasury_registry_settings `Close -> fail` / treasury_apply.authorizes (a `Close` redeemer is not `Apply`)",
    { hash: [registryPolicy, applyAuthHash] },
    async () =>
      closeParts({
        script: registryScript,
        settingsUtxo: registryUtxo,
        applyAuth,
        authorizer: applyAuthorizer,
      }),
    admin,
  );

  // The library's own builder refuses to wire a delegate that is not the
  // registry's current entry, so a stale registry is a clear error rather than
  // a rejected transaction.
  try {
    forwardParts({
      forwarderScript: adapter,
      logicAuthorizer: v2Authorizer,
      forwarderUtxo: position,
      settingsUtxo: registryUtxo,
    });
    console.log("  i the library's forwardParts wired the not-yet-registered v2 (unexpected)");
  } catch (err) {
    console.log(
      `  i the library's forwardParts refuses the not-yet-registered delegate: "${firstLine(err).slice(0, 120)}"`,
    );
  }

  // ------------------------------------------- 5. repoint the registry (governed)
  checks.scenario("repoint the registry, governed");
  console.log("\nRepointing the registry (Propose -> timelock -> Apply):");

  const repointed: Registry = new Map([[adapterHash, logicV2Hash]]);
  const positionBefore = {
    key: refKey(position.input),
    amount: amountKey(position),
    datum: position.output.plutusData,
    count: counterDatumFromUtxo(position).count,
  };
  console.log(
    `  the adapter's position to keep: ${positionBefore.key} (count ${positionBefore.count}); ` +
      `neither the Propose nor the Apply touches it`,
  );

  const proposeValidFrom = await chainNowMs(provider);
  const timing = proposalTiming({
    validFrom: proposeValidFrom,
    applyDelay: APPLY_DELAY,
    ttlMs: PROPOSE_TTL_MS,
  });
  const proposeHash = await accepted(
    `repoint: Propose { adapter -> v2 } (deployer key; next_apply ${asDate(timing.nextApply)})`,
    admin,
    proposeParts({
      script: registryScript,
      settingsUtxo: registryUtxo,
      datum: {
        current: registryToData(launched),
        next: null,
        nextApply: null,
      },
      newValue: registryToData(repointed),
      validFrom: proposeValidFrom,
      proposeAuth: keyCred(admin),
      applyDelay: APPLY_DELAY,
      ttlMs: PROPOSE_TTL_MS,
    }),
  );
  registryUtxo = await scriptOutputOf(provider, proposeHash, registryAddr);
  const queued = decodeSettingsDatum(registryUtxo.output.plutusData!);
  {
    const currentStillV1 = readRegistry(registryUtxo).get(adapterHash) === logicV1Hash;
    const pendingIsV2 = sameData(queued.next, registryToData(repointed));
    const pendingAhead = queued.nextApply === timing.nextApply;
    assert(
      "the repoint is queued, not live: current untouched, next = the new map",
      currentStillV1 && pendingIsV2 && pendingAhead,
      `current = { ${renderRegistry(readRegistry(registryUtxo))} }; ` +
        `next = { adapter -> ${short(logicV2Hash)} }; next_apply ${asDate(queued.nextApply ?? 0)}`,
    );
  }
  console.log(
    `  the change opens at ${asDate(queued.nextApply ?? 0)}; waiting out the timelock on chain ...`,
  );
  const waitStarted = Date.now();
  await waitUntilChainTimeMs(provider, (queued.nextApply ?? 0) + PHASE_SLACK, 300_000);
  const waitedMs = Date.now() - waitStarted;

  // The apply is built and paid for by `owner`, never the deployer: the
  // authorisation is the `treasury_apply` withdraw-0, not a key. Its signers
  // are read back off the signed transaction, so "no registry key needed" is
  // evidence rather than a claim.
  const applyTx = await buildWith(
    provider,
    owner,
    applyParts({
      script: registryScript,
      settingsUtxo: registryUtxo,
      datum: {
        current: registryToData(launched),
        next: registryToData(repointed),
        nextApply: queued.nextApply,
      },
      validFrom: await chainNowMs(provider),
      applyAuth,
      authorizer: applyAuthorizer,
    }),
  );
  const applySigned = await owner.wallet.signTx(applyTx, true);
  const signers = await signerKeyHashes(applySigned);
  const signedByOwner = signers.includes(owner.keyHash);
  const signedByAdmin = signers.includes(admin.keyHash);
  assert(
    "the post-delay Apply needs no key: paid by the third party, not the deployer",
    signedByOwner && !signedByAdmin,
    `signers ${signers.map(short).join(", ") || "(none parsed)"} (deployer signed: ${signedByAdmin})`,
  );
  const applyHash = await owner.wallet.submitTx!(applySigned);
  await waitForTx(provider, applyHash);
  console.log(`  v the Apply landed (${applyHash.slice(0, 16)}...)`);

  registryUtxo = await scriptOutputOf(provider, applyHash, registryAddr);
  const applied = readRegistry(registryUtxo);
  assert(
    "the repointed lookup resolves: the registry now maps the adapter to v2",
    applied.size === 1 && applied.get(adapterHash) === logicV2Hash &&
      registeredDelegate(registryUtxo, adapterHash) === logicV2Hash,
    `readRegistry(${refKey(registryUtxo.input)}) = { ${renderRegistry(applied)} } ` +
      `(waited ${(waitedMs / 1_000).toFixed(1)}s)`,
  );

  // The position must be exactly where it was: the repoint moved only the
  // registry UTxO. A fresh read of the adapter's *unspent* outputs finds it by
  // its own reference, and the next check spends that very reference, so the
  // ledger confirms it was never moved either.
  const reread = (await provider.fetchAddressUTxOs(adapterAddr)).find(
    (u) => refKey(u.input) === positionBefore.key,
  );
  assert(
    "repointing moved no UTxO: the adapter's position is still unspent, value and datum intact",
    reread !== undefined &&
      amountKey(reread) === positionBefore.amount &&
      reread.output.plutusData === positionBefore.datum,
    `${positionBefore.key} still carries ${positionBefore.amount} with the same datum ` +
      `(and the next check spends exactly that reference)`,
  );

  // --------------------------------- 6. the new delegate is the one that runs
  checks.scenario("the new delegate is the one that runs");
  console.log("\nAfter the repoint, the NEW delegate is the one that must run:");

  // v2 reads either counter shape and writes `Stepped`; the library has no
  // builder for that continuation, so the parts that carry it are built here.
  const steppedFrom = refKey(position.input);
  const nextCount = steppedCounterFromUtxo(position).count + 1;
  const steppedHash = await accepted(
    "position spent through the adapter - the NEW delegate must run",
    admin,
    [
      ...authorizationParts(scriptCred(logicV2Hash), v2Authorizer),
      referenceInput({ utxo: registryUtxo }),
      spend.plutus({
        utxo: position,
        script: adapter,
        redeemer: { data: tickRedeemer() },
      }),
      output({
        address: adapterAddr,
        value: position.output.amount,
        datum: { type: "inline", data: steppedContinuationFor(position) },
      }),
    ] as unknown as PartsInput,
  );
  position = await scriptOutputOf(provider, steppedHash, adapterAddr);
  {
    let oldShapeRejected = false;
    try {
      counterDatumFromUtxo(position);
    } catch {
      oldShapeRejected = true;
    }
    const stepped = steppedCounterFromUtxo(position);
    const steppedFromTag =
      stepped.prevInput === null ? "(none)" : refKey(stepped.prevInput);
    assert(
      "the new logic ran: the position's datum is now the `Stepped` shape",
      oldShapeRejected &&
        stepped.count === nextCount &&
        stepped.step === 1 &&
        steppedFromTag === steppedFrom,
      `position ${refKey(position.input)}: count ${stepped.count}, step ${stepped.step}, ` +
        `prev_input ${steppedFromTag} (the plain shape no longer decodes)`,
    );
  }

  // The old delegate's withdraw-0, and an unrelated script that always
  // approves: neither satisfies the adapter any more. The always-approving one
  // cannot fail on its own, so the refusal is unambiguously the adapter's.
  await refused(
    "the OLD delegate's withdraw-0 no longer satisfies the adapter",
    "treasury_liquidity_adapter -> delegate_invoked (the registry now names v2) / counter_logic -> delegated_to (nothing is delegated to it)",
    { hash: [adapterHash, logicV1Hash] },
    async (): Promise<PartsInput> => [
      ...authorizationParts(scriptCred(logicV1Hash), v1Authorizer),
      referenceInput({ utxo: registryUtxo }),
      spend.plutus({
        utxo: position,
        script: adapter,
        redeemer: { data: tickRedeemer() },
      }),
      output({
        address: adapterAddr,
        value: position.output.amount,
        datum: { type: "inline", data: steppedContinuationFor(position) },
      }),
    ],
    admin,
  );

  await refused(
    "an unrelated script's withdraw-0 does not satisfy the adapter either",
    "treasury_liquidity_adapter -> delegate_invoked (only the registered delegate does)",
    { purpose: "spend", hash: adapterHash },
    async (): Promise<PartsInput> => [
      ...authorizationParts(scriptCred(fixtureHash), {
        scriptCbor: ALWAYS_TRUE.cbor,
        redeemer: mConStr0([]),
      }),
      referenceInput({ utxo: registryUtxo }),
      spend.plutus({
        utxo: position,
        script: adapter,
        redeemer: { data: tickRedeemer() },
      }),
      output({
        address: adapterAddr,
        value: position.output.amount,
        datum: { type: "inline", data: steppedContinuationFor(position) },
      }),
    ],
    admin,
  );

  // The registry survived the Close attempt and still holds the repointed map.
  const still: Registry = readRegistry(registryUtxo);
  assert(
    "the registry is still live after the Close attempt and still maps the adapter to v2",
    still.get(adapterHash) === logicV2Hash,
    `readRegistry(${refKey(registryUtxo.input)}) = { ${renderRegistry(still)} }`,
  );

  // ===================== 4.6 The DAO authorises the repoint ==================
  //
  // Everything above was authorised by a key. Here the same registry-shaped
  // change is authorised by governance: a second instance pins
  // `propose_auth = Script(treasury_bounds_effect)` (a deployment parameter),
  // the effect is pinned to exactly the map the community votes for, and the
  // poll's winner is that effect. The effect is shape-agnostic - it finds its
  // settings UTxO at run time by "script payment credential + NFT minted under
  // that same policy" and pins `next == Some(expected)` - so a `Map` pins
  // exactly as a `TreasurySettings` value does.
  //
  // One structural limit, made explicit below: a registry whose `propose_auth`
  // is the effect cannot name a forwarder that reads IT. The map is pinned by
  // the effect, the effect's hash is part of the registry's parameters, the
  // registry's policy is part of the forwarder's parameters, and the map names
  // the forwarder - a cycle. So this instance's map names the first adapter
  // (whose hash predates it, and which the rounds above repointed to v2). A
  // forwarder parameterised by THIS policy is therefore unregistered in it;
  // that is the last check, refused by the forwarder's own hash.
  checks.scenario("4.6 The DAO authorises the repoint");
  console.log(
    "\n4.6 The DAO authorises the repoint (propose_auth = Script(effect)):",
  );

  // 1. The DAO's stake token: the always-true fixture policy (a token is all
  //    the DAO needs to weight votes).
  const voter = await fundedAccount(provider, [10_000, 10_000, 5_000]);
  const stakePolicy = resolveScriptHash(ALWAYS_TRUE.cbor, "V3");
  const stakeTokenUnit = stakePolicy + STAKE_TOKEN_NAME;
  await mintTestToken(provider, owner, 1_000_000n, stakePolicy, STAKE_TOKEN_NAME);
  await mintTestToken(provider, voter, 1_000_000n, stakePolicy, STAKE_TOKEN_NAME);

  // 2. The DAO's own settings instance (the library's, carrying `DaoSettings`) -
  //    the same deployment `govern.ts` runs, separate from the treasury's.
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
  if (daoPolicy === registryPolicy || daoPolicy === registry2Policy) {
    throw new Error("a DAO settings instance collided with a registry instance");
  }

  // 3. The DAO stack: the library's stake + proposal, our vote fork.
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
  const daoVoteFork = use("treasury_vote.spend", [
    stakePolicy,
    STAKE_TOKEN_NAME,
    daoPolicy,
    SETTINGS_TOKEN_NAME,
    CANCEL_CUTOFF,
  ]);
  const daoVoteAddr = voteScriptAddress(daoVoteFork, NETWORK_ID);
  const daoVotePolicy = resolveScriptHash(daoVoteFork.code, "V3");

  // 4. Launch the DAO settings UTxO: custom, because the `DaoSettings` datum is
  //    big enough to push the output past the library builder's default.
  const daoSettings: DaoSettings = {
    thresholds: THRESHOLDS,
    timings: TIMINGS,
    stakeValidator: resolveScriptHash(stake.code, "V3"),
    proposalValidator: proposalPolicy,
    voteValidator: daoVotePolicy,
  };
  const daoCol = (await admin.wallet.getCollateral!())[0];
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
      daoCol.input.txHash,
      daoCol.input.outputIndex,
      daoCol.output.amount,
      daoCol.output.address,
    )
    .changeAddress(admin.address)
    .selectUtxosFrom(spendableUtxos(await admin.wallet.getUtxos()))
    .complete();
  const daoHash = await signAndSubmit(admin, daoTx);
  await waitForTx(provider, daoHash);
  const daoUtxo = await scriptOutputOf(provider, daoHash, daoAddr);
  console.log(
    `  DAO settings at ${daoAddr} (policy ${short(daoPolicy)}, vote fork ${short(daoVotePolicy)})`,
  );

  // 5. The effect, pinned to the map the round installs, then the registry
  //    instance whose ONLY proposer is that effect. Order is linear: the effect
  //    pins the proposal policy and the value, never the instance.
  const daoOld: Registry = new Map([[adapterHash, logicV1Hash]]);
  const daoNew: Registry = new Map([[adapterHash, logicV2Hash]]);
  const daoEffect = use("treasury_bounds_effect.withdraw", [
    proposalPolicy,
    SETTINGS_TOKEN_NAME,
    registryToData(daoNew),
  ]);
  const daoEffectHash = resolveScriptHash(daoEffect.code, "V3");
  const daoEffectRegistered = await registerStakeCredential(
    provider,
    admin,
    daoEffectHash,
  );
  console.log(
    `  effect ${short(daoEffectHash)} pinned to { ${renderRegistry(daoNew)} } ` +
      `(withdraw account registered: ${daoEffectRegistered})`,
  );

  const govSeed = spendableUtxos(await admin.wallet.getUtxos())[0];
  const govParams = [
    outputRefToData(govSeed.input),
    credentialToData(scriptCred(daoEffectHash)),
    credentialToData(applyAuth),
    APPLY_DELAY,
    SETTINGS_TOKEN_NAME,
  ];
  const govScript = use("treasury_registry_settings.spend", govParams);
  const govMintScript = use("treasury_registry_settings.mint", govParams);
  const govAddr = serializePlutusScript(
    govScript,
    undefined,
    NETWORK_ID,
  ).address;
  const govPolicy = resolveScriptHash(govScript.code, "V3");
  const govLive: SettingsDatum = {
    current: registryToData(daoOld),
    next: null,
    nextApply: null,
  };
  const govHash = await accepted(
    "4.6 launch a DAO-governed registry (propose_auth = Script(effect))",
    admin,
    launchParts({
      script: govMintScript,
      seedUtxo: govSeed,
      datum: govLive,
      applyAuth,
      authorizer: applyAuthorizer,
      minUtxoLovelace: REGISTRY_MIN_LOVELACE,
      networkId: NETWORK_ID,
    }),
  );
  let govUtxo = await scriptOutputOf(provider, govHash, govAddr);
  {
    const map = readRegistry(govUtxo);
    assert(
      "4.6 the DAO-governed registry is live with its map and the effect as its only proposer",
      map.get(adapterHash) === logicV1Hash && !map.has(govPolicy),
      `readRegistry(${refKey(govUtxo.input)}) = { ${renderRegistry(map)} }; ` +
        `policy ${short(govPolicy)}; propose_auth = Script(${short(daoEffectHash)})`,
    );
  }

  // 6. An unauthorised `Propose`: the same pinned value, but the withdraw-0
  //    presented is the fixture's - `is_authorized(Script(effect))` is not
  //    satisfied, so the instance's own spend script refuses it.
  await refused(
    "4.6 Propose carrying the pinned map, authorised by a foreign withdraw-0",
    "treasury_registry_settings.validate_spend -> is_authorized(propose_auth) (the withdrawal is not the effect's)",
    { purpose: "spend", hash: govPolicy },
    async () =>
      proposeParts({
        script: govScript,
        settingsUtxo: govUtxo,
        datum: govLive,
        newValue: registryToData(daoNew),
        validFrom: await chainNowMs(provider),
        proposeAuth: scriptCred(stakePolicy),
        authorizer: { scriptCbor: ALWAYS_TRUE.cbor, redeemer: mConStr0([]) },
        applyDelay: APPLY_DELAY,
      }),
    admin,
  );

  // 7. One round: propose -> vote -> tally -> close the poll AND queue the
  //    registry `Propose` in one transaction (the effect's withdraw-0 is what
  //    both the poll's `EndProposal` and the registry's `is_authorized` demand).
  const stakeBalance = (utxo: UTxO): bigint =>
    BigInt(
      utxo.output.amount.find((a) => a.unit === stakeTokenUnit)?.quantity ?? "0",
    );

  async function createPosition(who: Account, quantity: bigint): Promise<UTxO> {
    const utxos = spendableUtxos(await who.wallet.getUtxos());
    const hash = await accepted(
      `4.6 stake position (${short(who.keyHash)}, ${quantity} staked)`,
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
        stakedTokens: [{ unit: stakeTokenUnit, quantity: quantity.toString() }],
      }),
      utxos,
    );
    return scriptOutputOf(provider, hash, stakeAddr);
  }

  const ownerStake = await createPosition(owner, THRESHOLDS.create);
  const voterStake = await createPosition(voter, THRESHOLDS.execute);

  const opValidFrom = await chainNowMs(provider);
  const startTime = opValidFrom + CREATE_WINDOW_MS;
  const proposalTokenName = nftNameFromRef(ownerStake.input);
  const ownerInStake = stakeBalance(ownerStake);
  const results = [daoEffectHash];
  const draftDatum: ProposalDatum = {
    thresholds: THRESHOLDS,
    timingConfig: TIMINGS,
    startTime,
    status: { kind: "Draft", cosigningStake: ownerInStake },
    results,
  };
  const createHash = await accepted(
    `4.6 propose (draft; results = [effect ${short(daoEffectHash)}])`,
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

  const votingDatum: ProposalDatum = {
    ...draftDatum,
    status: { kind: "Voting" },
  };
  const votingHash = await accepted(
    "4.6 accept draft (Draft -> Voting)",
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
  const voterInStake = stakeBalance(voterStake);
  const voteDatum: VoteDatum = {
    stakeOwner: keyCred(voter),
    proposal: proposalTokenName,
    votedOption: 0,
    stake: voterInStake,
  };
  const voteHash = await accepted(
    `4.6 vote (option 0, ${voterInStake} staked, execute >= ${THRESHOLDS.execute})`,
    voter,
    voteParts({
      voteScript: daoVoteFork,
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
  const voteUtxo = await scriptOutputOf(provider, voteHash, daoVoteAddr);

  await waitUntilChainTimeMs(provider, votingEnd + PHASE_SLACK);
  const tallyStageDatum: ProposalDatum = {
    ...draftDatum,
    status: { kind: "Tally", votes: [0n] },
  };
  const endVotingHash = await accepted(
    "4.6 end voting stage (Voting -> Tally)",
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
    `4.6 tally (${voterInStake} staked for option 0)`,
    owner,
    tallyParts({
      script: proposal,
      proposalUtxo: tallyStageUtxo,
      settingsUtxo: daoUtxo,
      datum: tallyStageDatum,
      validFrom: await chainNowMs(provider),
      continuationDatum: countedDatum,
      voteScript: daoVoteFork,
      votes: [{ voteUtxo, ownerAddress: voter.address }],
    }),
  );
  const talliedUtxo = await scriptOutputOf(provider, tallyHash, proposalAddr);

  const tallyEnd = votingEnd + TIMINGS.tallyLength;
  await waitUntilChainTimeMs(provider, tallyEnd + PHASE_SLACK);

  // The closure: `EndProposal { winner: effect }` declares the poll's outcome,
  // the same effect withdraw-0 satisfies the registry's `is_authorized`, and
  // the registry `Propose` queues the pinned map. One transaction, both gates.
  async function closure(newValue: Data): Promise<{
    parts: PartsInput;
    validFrom: number;
    timing: { untilMs: number; nextApply: number };
  }> {
    const validFrom = await chainNowMs(provider);
    const end = (
      endProposalParts({
        script: proposal,
        proposalUtxo: talliedUtxo,
        datum: countedDatum,
        validFrom,
        winnerEffect: { script: daoEffect },
      }) as unknown as Array<{ kind?: string }>
    ).filter((part) => part?.kind !== "validity");
    const timing = proposalTiming({ validFrom, applyDelay: APPLY_DELAY });
    const propose = proposeParts({
      script: govScript,
      settingsUtxo: govUtxo,
      datum: govLive,
      newValue,
      validFrom,
      proposeAuth: scriptCred(daoEffectHash),
      authorizer: { manual: true },
      applyDelay: APPLY_DELAY,
    });
    return {
      parts: [...end, ...propose] as unknown as PartsInput,
      validFrom,
      timing,
    };
  }

  const authorised = await closure(registryToData(daoNew));
  const authorisedHash = await accepted(
    "4.6 close poll (EndProposal{winner} + registry Propose, next = the pinned map)",
    owner,
    authorised.parts,
  );
  govUtxo = await scriptOutputOf(provider, authorisedHash, govAddr);
  const queuedGov = decodeSettingsDatum(govUtxo.output.plutusData!);
  const proposalBurned = (await provider.fetchUTxOs(authorisedHash)).every(
    (u) => u.output.address !== proposalAddr,
  );
  {
    const currentUnchanged =
      readRegistry(govUtxo).get(adapterHash) === logicV1Hash;
    const pendingIsPinned = sameData(queuedGov.next, registryToData(daoNew));
    const pendingAhead =
      queuedGov.nextApply !== null &&
      queuedGov.nextApply === authorised.timing.nextApply;
    assert(
      "4.6 the DAO's decision landed in the registry and is queued behind the timelock",
      currentUnchanged && pendingIsPinned && pendingAhead && proposalBurned,
      `current = { ${renderRegistry(readRegistry(govUtxo))} }; ` +
        `next = { ${renderRegistry(daoNew)} }; ` +
        `next_apply ${asDate(queuedGov.nextApply ?? 0)} ` +
        `(proposer baked ${asDate(authorised.timing.nextApply)}); ` +
        `proposal NFT burned: ${proposalBurned}`,
    );
  }

  // 8. The Apply gate, ahead of the timelock. The library's `applyParts`
  //    refuses it client-side; the same apply is built by hand below so the
  //    SCRIPT weighs in.
  const pendingGov: SettingsDatum = {
    current: registryToData(daoNew),
    next: registryToData(daoNew),
    nextApply: queuedGov.nextApply,
  };
  try {
    applyParts({
      script: govScript,
      settingsUtxo: govUtxo,
      datum: pendingGov,
      validFrom: await chainNowMs(provider),
      applyAuth,
      authorizer: applyAuthorizer,
    });
    console.log("  i applyParts would build the early apply (unexpected)");
  } catch (err) {
    console.log(
      `  i the library's applyParts refuses the same apply client-side: "${firstLine(err).slice(0, 110)}"`,
    );
  }
  await refused(
    "4.6 Apply before next_apply elapses (the timelock gate)",
    "treasury_registry_settings.validate_spend -> validate_apply (validity lower bound < next_apply)",
    { purpose: "spend", hash: govPolicy },
    async (): Promise<PartsInput> => [
      ...authorizationParts(applyAuth, applyAuthorizer),
      spend.plutus({
        utxo: govUtxo,
        script: govScript,
        redeemer: { data: (tx) => applyRedeemer(tx.output(DAO_OUT)) },
      }),
      output({
        label: DAO_OUT,
        address: govUtxo.output.address,
        value: govUtxo.output.amount,
        datum: {
          type: "inline",
          data: settingsDatumToData({
            current: pendingGov.next!,
            next: null,
            nextApply: null,
          }),
        },
      }),
      validity({ from: await chainNowMs(provider) }),
    ],
    admin,
  );

  // 9. The Apply after the delay, built and paid for by the third party: the
  //    authorisation is the `treasury_apply` withdraw-0, never the deployer key.
  console.log(
    `  the change opens at ${asDate(queuedGov.nextApply ?? 0)}; waiting out the timelock on chain ...`,
  );
  await waitUntilChainTimeMs(provider, (queuedGov.nextApply ?? 0) + PHASE_SLACK, 300_000);
  const govApplyTx = await buildWith(
    provider,
    owner,
    applyParts({
      script: govScript,
      settingsUtxo: govUtxo,
      datum: pendingGov,
      validFrom: await chainNowMs(provider),
      applyAuth,
      authorizer: applyAuthorizer,
    }),
  );
  const govApplySigned = await owner.wallet.signTx(govApplyTx, true);
  const govSigners = await signerKeyHashes(govApplySigned);
  const govByOwner = govSigners.includes(owner.keyHash);
  const govByAdmin = govSigners.includes(admin.keyHash);
  assert(
    "4.6 the post-delay Apply needs no key: paid by the third party, not the deployer",
    govByOwner && !govByAdmin,
    `signers ${govSigners.map(short).join(", ") || "(none parsed)"} (deployer signed: ${govByAdmin})`,
  );
  const govApplyHash = await owner.wallet.submitTx!(govApplySigned);
  await waitForTx(provider, govApplyHash);
  govUtxo = await scriptOutputOf(provider, govApplyHash, govAddr);
  const govApplied: Registry = readRegistry(govUtxo);
  assert(
    "4.6 the DAO-authorised repoint landed: the registry maps the adapter to the new delegate",
    govApplied.get(adapterHash) === logicV2Hash &&
      registeredDelegate(govUtxo, adapterHash) === logicV2Hash,
    `readRegistry(${refKey(govUtxo.input)}) = { ${renderRegistry(govApplied)} }`,
  );

  // 10. A forwarded spend through the mapped adapter runs the new delegate.
  {
    const parts = [
      ...authorizationParts(scriptCred(logicV2Hash), v2Authorizer),
      referenceInput({ utxo: registryUtxo }),
      spend.plutus({
        utxo: position,
        script: adapter,
        redeemer: { data: tickRedeemer() },
      }),
      output({
        address: adapterAddr,
        value: position.output.amount,
        datum: { type: "inline", data: steppedContinuationFor(position) },
      }),
    ] as unknown as PartsInput;
    const ranHash = await accepted(
      "4.6 a forwarded spend through the mapped adapter runs the new delegate",
      admin,
      parts,
    );
    const ran = await scriptOutputOf(provider, ranHash, adapterAddr);
    const state = steppedCounterFromUtxo(ran);
    assert(
      "4.6 the new delegate ran on that spend (the continuation is its `Stepped` schema)",
      state.step === 1 && state.prevInput !== null,
      `position ${refKey(ran.input)}: count ${state.count}, step ${state.step}` +
        (state.prevInput === null ? "" : `, prev_input ${refKey(state.prevInput)}`),
    );
    position = ran;
  }

  // 11. The cycle, on-chain: the forwarder parameterised by THIS registry is
  //     not - and cannot be - a key in the map the effect pinned, so its lookup
  //     resolves to nothing and the forwarder refuses the spend. (A forwarder
  //     that discovers its registry at run time would lift this; that is an
  //     on-chain change, not an off-chain ordering trick.)
  const cycled = use("treasury_liquidity_adapter.else", [
    govPolicy,
    SETTINGS_TOKEN_NAME,
  ]);
  const cycledHash = resolveScriptHash(cycled.code, "V3");
  const cycledAddr = serializePlutusScript(
    cycled,
    undefined,
    NETWORK_ID,
  ).address;
  assert(
    "4.6 the hash cycle is visible in the map: the registry cannot name a forwarder parameterised by itself",
    govApplied.get(adapterHash) === logicV2Hash && !govApplied.has(cycledHash),
    `own hash ${short(cycledHash)} is absent from readRegistry(${refKey(govUtxo.input)}); ` +
      `the map names the first adapter (${short(adapterHash)}) - adapter <- policy <- effect <- pinned map <- adapter`,
  );
  const cycledFundHash = await accepted(
    "4.6 fund the address of a forwarder that reads the DAO-governed registry",
    admin,
    [
      output({
        address: cycledAddr,
        value: [{ unit: "lovelace", quantity: UNREGISTERED_LOVELACE }],
      }),
    ] as unknown as PartsInput,
  );
  const cycledUtxo = await scriptOutputOf(
    provider,
    cycledFundHash,
    cycledAddr,
  );
  await refused(
    "4.6 that forwarder is unregistered in the registry it reads (the cycle, refused on-chain)",
    "forward.validate_forward -> registry.lookup (no entry for this own hash: the effect pinned the map, so its keys predate the instance)",
    { purpose: "spend", hash: cycledHash },
    async (): Promise<PartsInput> => [
      referenceInput({ utxo: govUtxo }),
      spend.plutus({
        utxo: cycledUtxo,
        script: cycled,
        redeemer: { data: opaqueRedeemer() },
      }),
      output({
        address: cycledAddr,
        value: cycledUtxo.output.amount,
      }),
    ],
    admin,
  );

  } catch (err) {
    return {
      flow: "registry",
      checks: checks.checks,
      error: describeError(err),
    };
  }
  return { flow: "registry", checks: checks.checks };
}

/** CLI: run the flow, print every check, and exit non-zero on any failure. */
async function main(): Promise<void> {
  const report = await runRegistry();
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
