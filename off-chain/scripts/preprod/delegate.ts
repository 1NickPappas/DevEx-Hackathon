/**
 * Delegate - the flagship treasury's stake credential, registered and delegated
 * on preprod, through the treasury's own rules.
 *
 * The treasury sits at a **base address**: payment = the wallet script, stake =
 * `treasury_stake` (`on-chain/lib/treasury/stake.ak`). Its stake half is a
 * script, which is what makes the pitch ("idle ada stays delegated, earning
 * native staking rewards") structural rather than a promise:
 *
 *   - **registration is permissionless** - the credential's `publish` rule is
 *     the library's `withdraw_zero.accept_registration`, so anyone may bring it
 *     to life by paying the ledger's deposit (refundable). On the live flagship
 *     it is **not** registered: `GET /accounts/<stake address>` reports
 *     `active: false, registered: false`, so `deployTreasury`'s certificate did
 *     not reach the chain for this instance. Do not take that fact from this
 *     comment - read the account, which is what this flow does. When the account
 *     is absent, this flow sends the certificate itself;
 *   - **delegation is a DAO decision** - the same `publish` rule refuses every
 *     other certificate unless the transaction spends a poll that closed with
 *     `EndProposal { winner }` naming the **fixed** `treasury_stake_delegation`
 *     effect, that effect's withdraw-0 is present, and the certificate targets
 *     the pool the poll committed at `results[1]`. No key moves the treasury's
 *     stake, and a certificate cannot pick its own pool.
 *
 * This flow deploys nothing. It **adopts** the live deployment exactly as
 * `preprod-guardrails` does - `adoptTreasury` rebuilds every bound and both
 * instance scripts from `../.env` and refuses to proceed unless the rebuilt
 * hashes are the ones the chain holds - and then drives the two halves above
 * against the chain, submitting only with `--submit`.
 *
 * ## Why the round moves the DAO's phase lengths first
 *
 * A poll's timeline is not the caller's to choose: the library's
 * `proposal/mint.ak` forces `timing_config = settings.timings` and
 * `start_time = the create transaction's validity upper bound`, and the ledger
 * forces that upper bound to cover the inclusion slot. `EndProposal` - the only
 * status the delegation effect accepts as a win - requires
 * `lower >= start_time + draft + voting + tally`, and `lower` cannot name a slot
 * the chain has not reached. The flagship's DAO settings declare **days**
 * (1 d draft, 3 d voting, 1 d tally), so a delegation certificate built within
 * this session's horizon is impossible: not because a rule forbids it, but
 * because the timeline is five days long.
 *
 * The route taken is the DAO's **own** settings-change path, which is a rule and
 * not a way around one: `Propose` a value with shorter phases, wait out the
 * instance's apply delay, `Apply` it. The DAO settings instance is
 * key-authorised by its deployment (`propose_auth = apply_auth = the funder
 * key`), so those two transactions need only that signature. The **original
 * value is restored** at the end of the run, and both the shortened and the
 * restored values are read back off the chain rather than assumed. Nothing about
 * the delegation authorisation changes: the poll is still proposed, accepted,
 * voted, tallied and closed, the effect still has to win, and the certificate
 * still has to name `results[1]`.
 *
 *   just -f off-chain/Justfile preprod-delegate             # build only, print the plan
 *   just -f off-chain/Justfile preprod-delegate --submit    # run it, reading the chain back
 *
 * The seam decides the chain, exactly as it does for the other preprod scripts:
 * with `INDEXER_URL` blank this is preprod and the flagship. `--pool <id>`
 * overrides the pool (a `pool1...` bech32 id or a 56-hex cold key hash);
 * otherwise one is chosen off the chain (the first registered, ticker-carrying
 * pool in Blockfrost's list).
 *
 * **What this proves, and what it does not.** Delegation state is provable
 * immediately: `GET /accounts/{stake address}` reports the credential active
 * with the pool the poll committed. **Rewards are not** - they settle at epoch
 * boundaries on a real network (preprod's epochs are five days), so a freshly
 * delegated reward account holds nothing and there is no harvest to make. The
 * treasury's `withdraw` rule (a positive withdrawal must land in a wallet
 * continuation at the treasury address) is what a later harvest runs through;
 * this flow asserts the state, never accrual.
 *
 * See `openspec/changes/bounded-liquidity-dao` (tasks 7.5 and 9.2),
 * `docs/preprod.md` and `.agents/standards.md`.
 */

import { pathToFileURL } from "node:url";

import {
  applyParts,
  nftNameOf,
  proposalTiming,
  proposeParts,
  type ProposalThresholds,
  type ProposalTimingConfig,
  type SettingsDatum,
} from "@contracts-library/meshjs";
import {
  certificate,
  type Data,
  deserializeAddress,
  deserializePoolId,
  MeshWallet,
  mConStr0,
  mint,
  type PartsInput,
  pubKeyAddress,
  resolveScriptHash,
  serializeAddressObj,
  serializePoolId,
  serializeRewardAddress,
  type UTxO,
  validity,
} from "@meshsdk/core";

import {
  decodeSettingsDatum,
  toMeshData,
  type SettingsDatumValue
} from "../../src/flows/chain-recover.js";
import {
  Checks,
  counts,
  describeError,
  printReport,
  type Report
} from "../../src/flows/checks.js";
import {
  asDate,
  delegationCertificate,
  delegationEffect,
  keyCred,
  registerScriptCredential,
  runPollRound,
  stakeRegistrationPart,
  type DaoStack,
  waitUntilChainTimeMs
} from "../../src/flows/dao-round.js";
import {
  adoptTreasury,
  type DeployedTreasury,
  outRefKey,
  WALLET_TOKEN_NAME
} from "../../src/flows/deploy.js";
import {
  devnetFunder,
  makeProvider,
  NETWORK_NAME,
  ON_DEVNET,
  STORE_URL,
  type YaciProvider
} from "../lib/devnet.js";
import {
  type Account,
  buildWith,
  chainNowMs,
  devnetEpochMs,
  landTx,
  NETWORK_ID,
  scriptOutputOf,
  spendableUtxos,
  partsAt,
  type PartsOrNow,
} from "../../src/flows/chain.js";
import {
  ALWAYS_TRUE
} from "../../src/flows/fixtures.js";
import {
  attributeRefusal,
  firstLine,
  type RefusalExpectation
} from "../../src/flows/refusal.js";
import { readEnv, recordPrefix } from "../lib/treasury-env.js";
import {
  ADA,
  flagshipConfig,
  flagshipExtraBounds,
  FLAGSHIP_THRESHOLD,
  TOKEN_NAME,
} from "./flagship.js";

// ------------------------------------------------------------------ constants

/** hex("stake") - the DAO's staked token name (minted by the fixture policy). */
const STAKE_TOKEN_NAME = "7374616b65";

/**
 * How many of the DAO's staked tokens this run mints to the funder. The
 * thresholds are 100 000 to propose and 200 000 to clear `execute`; the rest is
 * headroom for the change the two positions leave behind.
 */
const STAKE_SUPPLY = 1_000_000n;

/**
 * The phase lengths the delegation poll is created with, in ms.
 *
 * These are **not** the flagship's (see the header): they are the value this run
 * proposes into the DAO settings instance for the poll's duration and then
 * restores. A minute each is long enough that every phase boundary is crossed by
 * a real block, and short enough that the round finishes inside one session.
 */
const DELEGATION_PHASES: ProposalTimingConfig = {
  draftLength: 60_000,
  votingLength: 60_000,
  tallyLength: 60_000,
};

/** The propose window; `next_apply` is this plus the instance's own delay. */
const PROPOSE_TTL_MS = 10_000;

/**
 * How far ahead of the chain's tip the poll's `start_time` sits, in ms.
 *
 * It is the create transaction's validity upper bound (the library forces
 * `start_time` to equal it), and preprod's tip is the last block - about twenty
 * seconds old, with the next one twenty seconds away. `dao-round`'s 8 s devnet
 * default can expire before the create lands; two minutes is six blocks of room.
 */
const CREATE_WINDOW_MS = 120_000;

/**
 * The apply delay the DAO settings instance was launched with, in ms
 * (`dao-round.ts`'s `DAO_SETTINGS_APPLY_DELAY`). A constant because it is baked
 * into the instance; the chain decides whether it is right, since an `Apply`
 * before `next_apply` is refused.
 */
const DAO_APPLY_DELAY_MS = 4_000;

/**
 * How far apart submissions are spaced, in ms. The Submit API allows five a
 * minute and every step of this flow is a submission, so the run paces itself
 * rather than discovering the limit.
 */
const SUBMIT_SPACING_MS = 12_500;

/**
 * How many times a read is retried, and how long between attempts, in ms.
 *
 * The Demeter port answers a fraction of requests with an empty body - 10 of 40
 * reads in a burst, measured on this seam - and MeshJS's provider turns that
 * into an empty UTxO list rather than an error. Every address this flow reads is
 * one it knows holds something, so an empty answer is a failed read; a build
 * that believes the payer holds nothing fails with a coin-selection error far
 * from the cause, and one that believes a script output is missing fails inside
 * `dao-round`. Six attempts leave roughly one failed read in five thousand.
 */
const READ_ATTEMPTS = 6;
const READ_DELAY_MS = 1_500;

const SUBMIT = process.argv.includes("--submit");

/** The value after a flag, or undefined when the flag is absent. */
function valueOf(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index === -1 ? undefined : process.argv[index + 1];
}

const POOL_FLAG = valueOf("--pool");

// ---------------------------------------------------------------- small bits

const sleep = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

/** The fields of a constructor node in the builder's `Data` schema, or null. */
function fieldsOf(data: unknown): unknown[] | null {
  if (data === null || typeof data !== "object") return null;
  const node = data as { alternative?: unknown; fields?: unknown };
  if (!Array.isArray(node.fields)) return null;
  if (Number(node.alternative) !== 0) return null;
  return node.fields as unknown[];
}

/** A field of a `Data` node as a number (the builder stores ints as bigints). */
function numberOf(data: unknown): number | undefined {
  if (typeof data === "number") return data;
  if (typeof data === "bigint") return Number(data);
  return undefined;
}

/** A field of a `Data` node as a 28-byte hash (the builder stores bytes as hex). */
function hashHex(data: unknown): string | undefined {
  return typeof data === "string" && /^[0-9a-f]{56}$/.test(data) ? data : undefined;
}

/** The phases as one line, for the report. */
const describeTimings = (t: ProposalTimingConfig): string =>
  `draft ${t.draftLength / 1_000}s, voting ${t.votingLength / 1_000}s, ` +
  `tally ${t.tallyLength / 1_000}s`;

/**
 * The DAO's own terms, decoded from the settings instance's `current` value:
 * the thresholds a poll is admitted against, the phase lengths its timeline is
 * built from, and the value itself - kept in the builder's schema, because a
 * `Propose` must carry it back untouched.
 */
interface DaoTerms {
  thresholds: ProposalThresholds;
  timings: ProposalTimingConfig;
  /** The stake validator the instance names - the script a poll's stake locks. */
  stakeValidator: string;
  /** The proposal validator the instance names: the poll's own script. */
  proposalValidator: string;
  /** The vote validator the instance names. */
  voteValidator: string;
  /** The `current` value, in the builder's `Data` schema. */
  current: Data;
  /** The whole `SettingsDatum` the library's builders take. */
  datum: SettingsDatum;
}

function decodeDaoTerms(settings: SettingsDatumValue): DaoTerms | null {
  const current = toMeshData(settings.current);
  const outer = fieldsOf(current);
  if (outer === null || outer.length !== 5) return null;
  const thresholdFields = fieldsOf(outer[0]);
  const timingFields = fieldsOf(outer[1]);
  if (thresholdFields === null || timingFields === null) return null;
  const thresholds = thresholdFields.map(numberOf);
  const timings = timingFields.map(numberOf);
  if ([...thresholds, ...timings].some((value) => value === undefined)) return null;
  const [create, cosign, accept, vote, execute] = thresholds as number[];
  const [draftLength, votingLength, tallyLength] = timings as number[];
  const stakeValidator = hashHex(outer[2]);
  const proposalValidator = hashHex(outer[3]);
  const voteValidator = hashHex(outer[4]);
  if (
    stakeValidator === undefined ||
    proposalValidator === undefined ||
    voteValidator === undefined
  ) {
    return null;
  }
  return {
    stakeValidator,
    proposalValidator,
    voteValidator,
    thresholds: {
      create: BigInt(create!),
      cosign: BigInt(cosign!),
      accept: BigInt(accept!),
      vote: BigInt(vote!),
      execute: BigInt(execute!),
    },
    timings: {
      draftLength: draftLength!,
      votingLength: votingLength!,
      tallyLength: tallyLength!,
    },
    current,
    datum: { current, next: null, nextApply: null },
  };
}

/** The same value with its phase lengths replaced, everything else untouched. */
function withTimings(terms: DaoTerms, timings: ProposalTimingConfig): Data {
  const outer = fieldsOf(terms.current)!;
  return {
    alternative: 0,
    fields: [
      outer[0],
      mConStr0([timings.draftLength, timings.votingLength, timings.tallyLength]),
      outer[2],
      outer[3],
      outer[4],
    ],
  } as unknown as Data;
}

/**
 * An account whose UTxO reads go to the chain rather than to the wallet's own
 * view. `landTx` rebuilds around an input set the store has moved on, and a
 * rebuild is only useful if the read behind it is fresh: on a public network the
 * indexer settles a block or two behind the node.
 */
function chainRead(provider: YaciProvider, account: Account): Account {
  const wallet = new Proxy(account.wallet, {
    get(target, prop) {
      if (prop === "getUtxos") {
        return async () =>
          spendableUtxos(await provider.fetchAddressUTxOs(account.address));
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as Account["wallet"];
  return { ...account, wallet };
}

/**
 * `GET url` as JSON, retried while the port answers with nothing.
 *
 * The seam's own fetches do not go through MeshJS, so they need the retry of
 * `READ_ATTEMPTS` themselves. A 404 is an answer, not a failure: an account or a
 * pool that is not there is a fact about the chain.
 */
async function getJson<T>(url: string): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url);
      if (response.ok || response.status === 404) return (await response.json()) as T;
      if (attempt >= READ_ATTEMPTS) throw new Error(`a read failed: HTTP ${response.status}`);
    } catch (err) {
      if (attempt >= READ_ATTEMPTS) throw new Error("a read failed on every attempt");
      void err;
    }
    await sleep(READ_DELAY_MS);
  }
}

/**
 * The provider, with the reads this flow depends on retried.
 *
 * Wrapping the provider rather than each call site covers every consumer -
 * `buildWith`, `dao-round`'s `scriptOutputOf`, the account route - in one place,
 * and leaves the shared devnet seam (where an empty answer is legitimate) alone.
 */
function resilientProvider(provider: YaciProvider): YaciProvider {
  return new Proxy(provider, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      const call = (value as (...args: unknown[]) => unknown).bind(target);
      if (prop === "fetchAddressUTxOs") {
        return async (address: string) => {
          for (let attempt = 1; ; attempt += 1) {
            const utxos = (await call(address)) as UTxO[];
            if (utxos.length > 0 || attempt >= READ_ATTEMPTS) return utxos;
            await sleep(READ_DELAY_MS);
          }
        };
      }
      if (prop === "fetchAccountInfo") {
        return async (address: string) => {
          for (let attempt = 1; ; attempt += 1) {
            const info = (await call(address)) as { balance?: string };
            if (info?.balance !== undefined || attempt >= READ_ATTEMPTS) return info;
            await sleep(READ_DELAY_MS);
          }
        };
      }
      return call;
    },
  }) as YaciProvider;
}

/** A key account from a mnemonic, whose `address` is its enterprise address. */
async function keyAccount(provider: YaciProvider, mnemonic: string): Promise<Account> {
  const wallet = new MeshWallet({
    networkId: NETWORK_ID,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: mnemonic.trim().split(/\s+/) },
  });
  await wallet.init();
  const { pubKeyHash } = deserializeAddress(await wallet.getChangeAddress());
  const enterpriseAddress = serializeAddressObj(pubKeyAddress(pubKeyHash), NETWORK_ID);
  return { wallet, address: enterpriseAddress, keyHash: pubKeyHash, enterpriseAddress };
}

/**
 * `GET /accounts/{stake address}` through the port the seam is pointed at.
 *
 * This is the acceptance read: the request a human would make against
 * Blockfrost, and the only thing that counts as "the credential is delegated".
 * `registered` and `pool_id` are read from the port's own body - the client's
 * `AccountInfo` does not carry `registered`, and the criterion is what the
 * endpoint answers, not what a wrapper makes of it.
 */
interface AccountRead {
  /** The port's `active`: registered *and* delegated. */
  active: boolean;
  /** The port's `registered`: the reward account exists. */
  registered: boolean | null;
  /** The port's `pool_id`: the pool the credential is delegated to. */
  poolId: string | null;
  deposit: string | null;
  controlled: string;
  rewards: string;
  /** The port's answer, verbatim, for the record. */
  raw: string;
}

async function readAccount(provider: YaciProvider, stakeAddress: string): Promise<AccountRead> {
  const body = await getJson<{
    active?: boolean;
    registered?: boolean;
    pool_id?: string | null;
  }>(`${STORE_URL}accounts/${stakeAddress}`);
  const info = await provider.fetchAccountInfo(stakeAddress);
  return {
    active: body.active ?? info.active,
    registered: body.registered ?? null,
    poolId: body.pool_id ?? info.poolId ?? null,
    deposit: info.deposit ?? null,
    controlled: info.balance,
    rewards: info.rewards,
    raw: JSON.stringify(body),
  };
}

/** Poll the account route until `done`, or the deadline passes. */
async function waitForAccount(
  provider: YaciProvider,
  stakeAddress: string,
  done: (read: AccountRead) => boolean,
  timeoutMs = 300_000,
): Promise<AccountRead> {
  const deadline = Date.now() + timeoutMs;
  let read = await readAccount(provider, stakeAddress);
  while (!done(read) && Date.now() < deadline) {
    await sleep(5_000);
    read = await readAccount(provider, stakeAddress);
  }
  return read;
}

// ----------------------------------------------------------------- the pool

interface PoolChoice {
  /** The 28-byte cold key hash, which is what the certificate names. */
  hex: string;
  /** The bech32 form the account route reports. */
  bech32: string;
  /** The chain's own words about the pool, for the record. */
  evidence: string;
}

/** One pool's facts, as the chain reports them. */
async function poolFacts(hex: string): Promise<PoolChoice> {
  const bech32 = serializePoolId(hex);
  const info = await getJson<{
    pool_id: string;
    blocks_minted?: number;
    live_stake?: string;
    live_delegators?: number;
  }>(`${STORE_URL}pools/${bech32}`);
  const meta = await getJson<{ ticker?: string | null }>(
    `${STORE_URL}pools/${bech32}/metadata`,
  ).catch(() => ({}) as { ticker?: string | null });
  const ticker = meta.ticker ?? null;
  return {
    hex,
    bech32: info.pool_id,
    evidence:
      `${info.pool_id} (hex ${hex}) ticker ${ticker ?? "(none)"}, ` +
      `${info.blocks_minted ?? 0} blocks minted, ${info.live_stake ?? "?"} lovelace live ` +
      `stake, ${info.live_delegators ?? "?"} delegators`,
  };
}

/**
 * The pool the delegation is committed to.
 *
 * `--pool` pins it. Otherwise it is read off the chain: Blockfrost's pool list,
 * the first entry that carries a ticker and has not announced a retirement - a
 * real, registered pool rather than an id typed in from somewhere. A certificate
 * naming an unregistered pool is refused by the ledger, so this choice is
 * checked on the chain rather than assumed.
 */
async function choosePool(): Promise<PoolChoice> {
  if (POOL_FLAG !== undefined) {
    const hex = POOL_FLAG.startsWith("pool1")
      ? deserializePoolId(POOL_FLAG)
      : POOL_FLAG.toLowerCase();
    if (!/^[0-9a-f]{56}$/.test(hex)) {
      throw new Error(`--pool ${POOL_FLAG} is neither a pool1... id nor a 56-hex key hash`);
    }
    return await poolFacts(hex);
  }
  const list = await getJson<unknown>(`${STORE_URL}pools?count=20`);
  if (!Array.isArray(list)) throw new Error("the pool list is not a list");
  for (const id of list.slice(0, 12) as string[]) {
    const meta = await getJson<{ ticker?: string | null }>(
      `${STORE_URL}pools/${id}/metadata`,
    ).catch(() => ({}) as { ticker?: string | null });
    const ticker = meta.ticker ?? "";
    if (ticker === "") continue;
    const facts = await poolFacts(deserializePoolId(id));
    const pool = await getJson<{ retirement?: unknown[] }>(
      `${STORE_URL}pools/${facts.bech32}`,
    );
    if ((pool.retirement ?? []).length === 0) return facts;
  }
  throw new Error("no registered, ticker-carrying pool without a retirement was found");
}

// ------------------------------------------------------------------- the run

export async function runDelegate(): Promise<Report> {
  const checks = new Checks();
  try {
    const provider = resilientProvider(makeProvider());
    console.log(`network: ${NETWORK_NAME}${ON_DEVNET ? " (a devnet)" : ""}`);
    if (ON_DEVNET) {
      console.log(
        "note: the seam is on a devnet, so this proves that deployment, not preprod's " +
          "flagship - run with `INDEXER_URL=` (blank) for that",
      );
    }

    /** Keep submissions `SUBMIT_SPACING_MS` apart (the Submit API's 5 a minute). */
    let nextSubmitAt = 0;
    async function space(): Promise<void> {
      const waitMs = nextSubmitAt - Date.now();
      if (waitMs > 0) {
        console.log(`  i pacing: ${Math.ceil(waitMs / 1_000)}s (5 submissions a minute)`);
        await sleep(waitMs);
      }
      nextSubmitAt = Date.now() + SUBMIT_SPACING_MS;
    }

    // ----- the deployment's keys, from ../.env ------------------------------
    const values = readEnv();
    const prefix = recordPrefix(NETWORK_NAME);
    const operatorHashes = (values.get(`${prefix}OPERATORS`) ?? "")
      .split(",")
      .map((h) => h.trim())
      .filter((h) => h !== "");
    const mnemonics = (values.get(`${prefix}DEMO_OPERATOR_MNEMONICS`) ?? "")
      .split(",")
      .map((m) => m.trim())
      .filter((m) => m !== "");
    const payerIndex = Number.parseInt(values.get(`${prefix}PAYER_OPERATOR_INDEX`) ?? "3", 10);
    if (operatorHashes.length < FLAGSHIP_THRESHOLD || mnemonics.length !== operatorHashes.length) {
      throw new Error(
        `../.env records ${operatorHashes.length} operator hash(es) and ` +
          `${mnemonics.length} mnemonic(s) under ${prefix}; the flow needs the whole ` +
          "committee (run `just demo-boot` on preprod first)",
      );
    }
    if (!Number.isInteger(payerIndex) || payerIndex < 0 || payerIndex >= mnemonics.length) {
      throw new Error(
        `${prefix}PAYER_OPERATOR_INDEX=${payerIndex} is not one of the ${mnemonics.length} operators`,
      );
    }

    const funder = chainRead(provider, await devnetFunder(provider));
    const accounts = await Promise.all(mnemonics.map((phrase) => keyAccount(provider, phrase)));
    for (const [index, account] of accounts.entries()) {
      if (account.keyHash !== operatorHashes[index]?.toLowerCase()) {
        throw new Error(
          `operator ${index} derives ${account.keyHash.slice(0, 12)}..., but ` +
            `${prefix}OPERATORS names ${operatorHashes[index]?.slice(0, 12)}... - the ` +
            "mnemonic list and the hash list disagree",
        );
      }
    }
    const payer = accounts[payerIndex]!;
    const beneficiary = accounts[4]!;
    console.log(`funder:   ${funder.address}`);
    console.log(`operators: ${operatorHashes.length} (threshold ${FLAGSHIP_THRESHOLD})`);
    console.log(`payer:    operator ${payerIndex} at ${payer.address}`);

    // ----- adopt the live deployment, hash for hash ------------------------
    const fixturePolicy = resolveScriptHash(ALWAYS_TRUE.cbor, "V3");
    const config = flagshipConfig({
      operators: operatorHashes,
      recipients: [funder.address, payer.enterpriseAddress, beneficiary.enterpriseAddress],
      tokenUnit: fixturePolicy + TOKEN_NAME,
      feeBeneficiary: beneficiary.keyHash,
    });
    const interval = await devnetEpochMs(provider);
    console.log("");
    console.log("adopting the live deployment (rebuilding every script from `../.env`) ...");
    const deployed = await adoptTreasury(config, {
      provider,
      funder,
      interval,
      omitBounds: [],
      extraBounds: flagshipExtraBounds,
      log: (line) => console.log(`  ${line}`),
    });
    if (deployed === null) {
      throw new Error(
        "no deployment on this chain matches the configuration ../.env describes: the " +
          "scripts this flow would rebuild do not hash to the ones the chain holds. " +
          "Nothing is proven rather than something wrong - check " +
          `${prefix}OPERATORS / ${prefix}PAYER_ADDRESS, or re-run \`just demo-boot\`.`,
      );
    }
    console.log(`treasury: ${deployed.walletAddress}`);
    console.log(`wallet:   ${deployed.walletHash}`);

    // ----- the treasury's stake credential, against the chain --------------
    const dao: DaoStack = deployed.dao;
    const stake = deployed.stakeCredential;
    const stakeHash = deployed.stakeHash;
    const stakeAddress = deployed.stakeAddress;
    const recordedStake = values.get(`${prefix}ADDRESS_STAKECREDENTIAL`) ?? "";
    const walletStake = deserializeAddress(deployed.walletAddress).stakeCredentialHash;
    const recordedVote = values.get(`${prefix}ADDRESS_VOTE`) ?? "";
    const effect = delegationEffect(dao.proposalPolicy);
    const effectHash = resolveScriptHash(effect.code, effect.version);

    checks.scenario("the flagship, adopted hash for hash");
    checks.record(
      "the treasury's stake credential rebuilds to the reward account ../.env records",
      serializeRewardAddress(stakeHash, true, NETWORK_ID) === recordedStake,
      `rebuilt Script(${stakeHash}) -> ${serializeRewardAddress(stakeHash, true, NETWORK_ID)}; ` +
        `recorded ${recordedStake} - rebuilt from payment Script(${deployed.walletHash.slice(0, 12)}...), ` +
        `the wallet NFT, proposal policy ${dao.proposalPolicy.slice(0, 12)}..., and the delegation effect`,
    );
    checks.record(
      "the treasury's address carries that credential as its stake half",
      walletStake === stakeHash,
      `${deployed.walletAddress}: payment Script(${deserializeAddress(deployed.walletAddress).scriptHash}), ` +
        `stake Script(${walletStake})`,
    );
    const votePolicy = resolveScriptHash(dao.vote.code, dao.vote.version);
    checks.record(
      "the DAO's vote fork rebuilds to the hash the deployment records",
      votePolicy === deserializeAddress(recordedVote).scriptHash,
      `rebuilt ${votePolicy}; recorded ${deserializeAddress(recordedVote).scriptHash} - ` +
        "the same settings policy and cancel cutoff, so the round below is this DAO's",
    );
    checks.record(
      "the delegation effect is the one the stake credential pins",
      effectHash === deployed.delegationEffectHash,
      `treasury_stake_delegation(${dao.proposalPolicy.slice(0, 12)}...) = ${effectHash}`,
    );

    // ----- the DAO's own terms, off the chain ------------------------------
    const settingsDatum = decodeSettingsDatum(dao.settingsUtxo.output.plutusData);
    if (settingsDatum === null) {
      throw new Error("the DAO settings UTxO carries no decodable SettingsDatum");
    }
    if (settingsDatum.next !== null || settingsDatum.nextApply !== null) {
      throw new Error(
        "the DAO settings instance already carries a pending proposal; apply it (or wait " +
          "it out) before running this flow, which proposes a value of its own",
      );
    }
    const decodedTerms = decodeDaoTerms(settingsDatum);
    if (decodedTerms === null)
      throw new Error("the DAO settings datum does not decode as a DaoSettings");
    // Re-bound so the narrowed, non-null terms stay narrowed inside the
    // `restorePhases` closure below (control-flow narrowing is not carried into
    // nested functions).
    const terms = decodedTerms;
    const liveTimings = terms.timings;
    console.log("");
    console.log(`DAO settings: ${outRefKey(dao.settingsUtxo)} at ${dao.settingsAddr}`);
    console.log(`  phases:     ${describeTimings(liveTimings)}`);
    console.log(
      `  thresholds: create ${terms.thresholds.create}, cosign ${terms.thresholds.cosign}, ` +
        `accept ${terms.thresholds.accept}, vote ${terms.thresholds.vote}, ` +
        `execute ${terms.thresholds.execute}`,
    );
    const stakePolicy = resolveScriptHash(dao.stake.code, dao.stake.version);
    checks.record(
      "the DAO's stake validator rebuilds to the hash the settings datum names",
      stakePolicy === terms.stakeValidator,
      `rebuilt ${stakePolicy}; the settings instance names ${terms.stakeValidator} - the ` +
        "script the poll's stake positions are locked under",
    );
    checks.record(
      "the DAO's proposal validator rebuilds to the hash the settings datum names",
      dao.proposalPolicy === terms.proposalValidator,
      `rebuilt ${dao.proposalPolicy}; the settings instance names ${terms.proposalValidator} - ` +
        "the poll below lives under it, and the stake credential pins it",
    );
    checks.record(
      "the DAO's vote fork is the hash the settings datum names",
      votePolicy === terms.voteValidator,
      `rebuilt ${votePolicy}; the settings instance names ${terms.voteValidator}`,
    );
    console.log(`  delegation effect: ${effectHash}`);

    // ----- the pool, and the account's state before anything ---------------
    const pool = await choosePool();
    const before = await readAccount(provider, stakeAddress);
    console.log("");
    console.log(`pool:     ${pool.evidence}`);
    console.log(`account:  GET accounts/${stakeAddress}`);
    console.log(`          ${before.raw.slice(0, 400)}`);

    // ----- the ledger's stake deposit, read off the chain ------------------
    const params = await getJson<{ key_deposit?: string }>(
      `${STORE_URL}epochs/latest/parameters`,
    );
    const keyDeposit = BigInt(params.key_deposit ?? "2000000");
    checks.record(
      "the ledger's stake deposit is the 2 ADA the registration states",
      keyDeposit === 2n * ADA,
      `epochs/latest/parameters -> key_deposit ${keyDeposit} lovelace`,
    );

    // =====================================================================
    // 1. Registration - the credential's own `publish` rule
    // =====================================================================
    checks.scenario("registration (the credential's own publish rule)");
    const registration: PartsInput = [stakeRegistrationPart({ stake, deposit: keyDeposit })];
    const registrationTx = await buildWith(provider, funder, registration);
    console.log("");
    console.log(
      `=== register Script(${stakeHash.slice(0, 12)}...) (${registrationTx.length / 2} bytes) ===`,
    );
    console.log(`  certificate: RegisterCredential, deposit ${keyDeposit} lovelace (refundable)`);
    console.log(`  witness:     the stake credential's own publish handler`);
    checks.pass(
      "the registration certificate builds against the credential's own publish rule",
      `${registrationTx.length / 2} bytes, deposit ${keyDeposit}`,
    );

    /**
     * Build a certificate the credential must refuse and attribute the refusal
     * to the script that produced it. A refusal is a local evaluation, never a
     * submission, so each of these costs nothing.
     */
    async function expectRefused(
      label: string,
      expected: RefusalExpectation,
      parts: PartsInput,
    ): Promise<void> {
      let failure: unknown;
      try {
        await buildWith(provider, funder, parts);
      } catch (err) {
        failure = err;
      }
      if (failure === undefined) {
        checks.fail(label, "the transaction was ACCEPTED - the rule did not fire");
        return;
      }
      const refusal = attributeRefusal(failure, expected);
      console.log("");
      console.log(`=== refusal: ${label} ===`);
      console.log(`  targets: Script(${expected.hash})`);
      console.log(
        `  ledger:  ${refusal.message}${refusal.script === undefined ? "" : ` [script ${refusal.script}]`}`,
      );
      checks.record(
        label,
        refusal.matched,
        refusal.matched
          ? `refused by Script(${expected.hash}) (evaluator part: "${refusal.purpose}")\n` +
            `           ${refusal.message}`
          : `refused, but NOT by Script(${expected.hash}) (${expected.purpose}):\n` +
            `           ${firstLine(failure)}`,
      );
    }

    // The credential's `publish` rule is narrow: registration is the only
    // permissionless certificate, and even it may not carry a delegation.
    checks.scenario("the credential's publish rule, and what it refuses");
    const stakeWitness = {
      plutus: { code: stake.code, version: "V3" as const },
      redeemer: { data: mConStr0([]) },
    };
    const stakeCredentialInput = { type: "SCRIPT" as const, value: stakeHash };
    const atCredential: RefusalExpectation = { hash: stakeHash, purpose: "certificate" };

    await expectRefused(
      "a registration-and-delegation certificate is refused (a registration cannot smuggle a delegation past the vote)",
      atCredential,
      [
        certificate.stakeRegistrationAndDelegation({
          stake: stakeCredentialInput,
          pool: pool.hex,
          deposit: keyDeposit,
          witness: stakeWitness,
        }),
      ],
    );
    await expectRefused(
      "a deregistration is refused (the reward account stays alive, so a harvest cannot be broken by closing it)",
      atCredential,
      [
        certificate.stakeDeregistration({
          stake: stakeCredentialInput,
          refund: keyDeposit,
          witness: stakeWitness,
        }),
      ],
    );

    // =====================================================================
    // 2. The DAO's staked token, which the poll's positions are locked in
    // =====================================================================
    checks.scenario("the DAO's staked token");
    const stakeTokenUnit = fixturePolicy + STAKE_TOKEN_NAME;
    // The DAO's token is minted under the always-true fixture policy, so the
    // stake is permissionless: anyone funded may hold it and vote. This run
    // mints its own, rather than borrowing the deployment's position.
    const stakeMint: PartsInput = [
      mint.plutus({
        script: { code: ALWAYS_TRUE.cbor, version: "V3" },
        redeemer: { data: mConStr0([]) },
        assets: { [STAKE_TOKEN_NAME]: STAKE_SUPPLY },
      }),
    ];
    const stakeMintTx = await buildWith(provider, funder, stakeMint);
    checks.pass(
      "the staked-token mint builds against the DAO's own token policy",
      `${stakeMintTx.length / 2} bytes; ${STAKE_SUPPLY} of ${stakeTokenUnit}`,
    );

    // =====================================================================
    // 3. A delegation certificate with no poll behind it must be refused
    // =====================================================================
    checks.scenario("delegation is a poll, not a signature");
    await expectRefused(
      "a delegation certificate with no poll behind it is refused (a paying key is not a vote)",
      atCredential,
      [delegationCertificate({ stake, pool: pool.hex })],
    );

    if (!SUBMIT) {
      console.log("");
      console.log("not submitted. The plan this run would follow:");
      console.log(
        before.registered === true
          ? `  1. registration: already on chain (registered ${before.registered}) - nothing ` +
              `to send; the certificate this flow builds is the one the deployment sent`
          : `  1. register Script(${stakeHash.slice(0, 12)}...) - one certificate transaction, ` +
              `deposit ${keyDeposit} lovelace`,
      );
      console.log(
        `  2. propose the DAO's phases as ${describeTimings(DELEGATION_PHASES)} (the ` +
          `flagship's are ${describeTimings(liveTimings)}), wait ` +
          `${(PROPOSE_TTL_MS + DAO_APPLY_DELAY_MS) / 1_000}s, apply`,
      );
      console.log(
        `  3. one full poll round with results = [${effectHash.slice(0, 12)}..., ` +
          `${pool.hex.slice(0, 12)}...] - two stake positions, propose, accept, vote, end ` +
          "voting, tally, close with the delegation certificate",
      );
      console.log("  4. restore the DAO's phases and read the account route back");
      console.log("");
      console.log("re-run with --submit to send it.");
      return { flow: "preprod-delegate", checks: checks.checks };
    }

    /**
     * Build, sign with `who`, submit and wait; the ledger must accept it.
     * `landTx` rebuilds around an input set the chain has moved on, which is why
     * every build here reads its UTxOs from the chain.
     */
    async function acceptedTx(
      label: string,
      who: Account,
      build: (nowMs: number) => Promise<string>,
    ): Promise<string> {
      let hash: string;
      try {
        await space();
        hash = await landTx(provider, label, build, [who], (message) =>
          console.log(`  ${message}`),
        );
      } catch (err) {
        checks.fail(label, `expected ACCEPTED, got: ${firstLine(err)}`);
        throw err;
      }
      checks.pass(label, `accepted (${hash.slice(0, 16)}...)`);
      return hash;
    }

    const accepted = (
      label: string,
      who: Account,
      parts: PartsOrNow,
    ): Promise<string> =>
      acceptedTx(label, who, async (nowMs) =>
        buildWith(provider, who, await partsAt(parts, nowMs), undefined, nowMs),
      );

    // ----- 1. the registration, for real -----------------------------------
    if (before.registered === true) {
      checks.pass(
        "the reward account is already registered - the deployment paid the deposit, so this run sends no second certificate",
        `GET accounts/${stakeAddress} -> registered ${before.registered}, active ${before.active}, ` +
          `pool_id ${before.poolId ?? "(none)"}; the deployment's own ` +
          "`RegisterCredential` is the certificate this flow builds above",
      );
    } else {
      const registrationHash = await accepted(
        `register the treasury's stake credential (RegisterCredential, ${keyDeposit} lovelace)`,
        funder,
        registration,
      );
      const registered = await waitForAccount(provider, stakeAddress, (read) => read.active);
      checks.record(
        "the ledger reports the credential registered - the publish rule accepted RegisterCredential",
        registered.active,
        `tx ${registrationHash}; GET accounts/${stakeAddress} -> active ${registered.active}, ` +
          `deposit ${registered.deposit}, pool_id ${registered.poolId ?? "(none)"}, ` +
          `controlled ${registered.controlled} lovelace, rewards ${registered.rewards}`,
      );
    }

    // =====================================================================
    // 4. The stake the poll needs, before anything is changed
    // =====================================================================
    // Both of these are prerequisites of the round, and neither depends on the
    // phases - so they are done *before* the settings instance is touched, and
    // a failure here leaves the flagship exactly as it was.
    await accepted(`mint ${STAKE_SUPPLY} of the DAO's staked token`, funder, stakeMint);

    await space();
    const effectRegistered = await registerScriptCredential(provider, funder, effectHash, () =>
      funder.wallet.getUtxos(),
    );
    checks.pass(
      "the delegation effect's reward account exists (its withdraw-0 is what the poll runs)",
      effectRegistered
        ? "registered by this run"
        : "already registered (a credential survives across runs)",
    );

    // =====================================================================
    // 5. The poll's phases, through the DAO's own settings path
    // =====================================================================
    checks.scenario("the poll's phase lengths, through the DAO's own settings path");
    const shortValue = withTimings(terms, DELEGATION_PHASES);
    const shortFrom = await chainNowMs(provider);
    const shortTiming = proposalTiming({
      validFrom: shortFrom,
      applyDelay: DAO_APPLY_DELAY_MS,
      ttlMs: PROPOSE_TTL_MS,
    });
    const shortProposeHash = await accepted(
      `propose the DAO's phases as ${describeTimings(DELEGATION_PHASES)}`,
      funder,
      proposeParts({
        script: dao.settings,
        settingsUtxo: dao.settingsUtxo,
        datum: terms.datum,
        newValue: shortValue,
        validFrom: shortFrom,
        proposeAuth: keyCred(funder),
        applyDelay: DAO_APPLY_DELAY_MS,
        ttlMs: PROPOSE_TTL_MS,
      }),
    );
    console.log(
      `  next_apply ${asDate(shortTiming.nextApply)} ` +
        `(in ${Math.round((shortTiming.nextApply - Date.now()) / 1_000)}s)`,
    );

    const proposed = await scriptOutputOf(provider, shortProposeHash, dao.settingsAddr);
    const proposedDatum = decodeSettingsDatum(proposed.output.plutusData);
    if (proposedDatum === null || proposedDatum.nextApply === null) {
      throw new Error("the Propose landed but the settings UTxO carries no pending proposal");
    }

    console.log(`waiting out the instance's ${DAO_APPLY_DELAY_MS / 1_000}s delay on chain ...`);
    await waitUntilChainTimeMs(provider, proposedDatum.nextApply + 1_000, 300_000);

    const shortApplyHash = await accepted(
      "apply the shortened phases",
      funder,
      applyParts({
        script: dao.settings,
        settingsUtxo: proposed,
        datum: { current: shortValue, next: shortValue, nextApply: proposedDatum.nextApply },
        validFrom: await chainNowMs(provider),
        applyAuth: keyCred(funder),
      }),
    );
    const shortSettingsUtxo = await scriptOutputOf(provider, shortApplyHash, dao.settingsAddr);
    const shortDatum = decodeSettingsDatum(shortSettingsUtxo.output.plutusData);
    const shortTerms = shortDatum === null ? null : decodeDaoTerms(shortDatum);
    checks.record(
      "the DAO settings UTxO now carries the shortened phases, read back off the chain",
      shortTerms !== null &&
        shortTerms.timings.draftLength === DELEGATION_PHASES.draftLength &&
        shortTerms.timings.votingLength === DELEGATION_PHASES.votingLength &&
        shortTerms.timings.tallyLength === DELEGATION_PHASES.tallyLength &&
        shortTerms.thresholds.create === terms.thresholds.create,
      shortTerms === null
        ? "the settings datum did not decode"
        : `${outRefKey(shortSettingsUtxo)} -> ${describeTimings(shortTerms.timings)}, ` +
          `thresholds unchanged (create ${shortTerms.thresholds.create}, ` +
          `execute ${shortTerms.thresholds.execute})`,
    );
    if (shortTerms === null) throw new Error("the applied settings datum did not decode");

    // =====================================================================
    // 6. The round: two stake positions, propose, accept, vote, tally
    // =====================================================================
    checks.scenario("the delegation poll");
    const pollDao: DaoStack = {
      ...dao,
      settingsUtxo: shortSettingsUtxo,
      thresholds: shortTerms.thresholds,
      timings: shortTerms.timings,
    };

    /**
     * Put the flagship's own phases back. The poll above ran under the short
     * ones, and a live deployment must not be left that way by anything that
     * happens in between - so this runs in a `finally`, not on the happy path.
     */
    async function restorePhases(): Promise<void> {
      checks.scenario("restoring the DAO's phases");
      const restoreFrom = await chainNowMs(provider);
      const restoreProposeHash = await accepted(
        `propose the DAO's phases back to ${describeTimings(liveTimings)}`,
        funder,
        proposeParts({
          script: dao.settings,
          settingsUtxo: shortSettingsUtxo,
          datum: { current: shortValue, next: null, nextApply: null },
          newValue: terms.current,
          validFrom: restoreFrom,
          proposeAuth: keyCred(funder),
          applyDelay: DAO_APPLY_DELAY_MS,
          ttlMs: PROPOSE_TTL_MS,
        }),
      );
      const restoreProposed = await scriptOutputOf(
        provider,
        restoreProposeHash,
        dao.settingsAddr,
      );
      const restoreDatum = decodeSettingsDatum(restoreProposed.output.plutusData);
      if (restoreDatum === null || restoreDatum.nextApply === null) {
        throw new Error(
          "the restore Propose landed but the settings UTxO carries no pending proposal",
        );
      }
      console.log(`waiting out the instance's ${DAO_APPLY_DELAY_MS / 1_000}s delay on chain ...`);
      await waitUntilChainTimeMs(provider, restoreDatum.nextApply + 1_000, 300_000);

      const restoreApplyHash = await accepted(
        "apply the restored phases",
        funder,
        applyParts({
          script: dao.settings,
          settingsUtxo: restoreProposed,
          datum: {
            current: terms.current,
            next: terms.current,
            nextApply: restoreDatum.nextApply,
          },
          validFrom: await chainNowMs(provider),
          applyAuth: keyCred(funder),
        }),
      );
      const restoredUtxo = await scriptOutputOf(provider, restoreApplyHash, dao.settingsAddr);
      const restoredDatum = decodeSettingsDatum(restoredUtxo.output.plutusData);
      const restoredTerms = restoredDatum === null ? null : decodeDaoTerms(restoredDatum);
      checks.record(
        "the DAO settings UTxO carries the flagship's own phases again, read back off the chain",
        restoredTerms !== null &&
          restoredTerms.timings.draftLength === liveTimings.draftLength &&
          restoredTerms.timings.votingLength === liveTimings.votingLength &&
          restoredTerms.timings.tallyLength === liveTimings.tallyLength,
        restoredTerms === null
          ? "the restored settings datum did not decode"
          : `${outRefKey(restoredUtxo)} -> ${describeTimings(restoredTerms.timings)}`,
      );
    }

    // =====================================================================
    // 7. The close, carrying the delegation certificate
    // =====================================================================
    let delegateHash = "";
    try {
      const poll = await runPollRound({
        provider,
        dao: pollDao,
        proposer: funder,
        voter: funder,
        // `results = [delegation effect, pool]`: option 0 is the executed winner,
        // option 1 is the pool commitment the credential reads.
        results: [effectHash, pool.hex],
        label: "delegation poll",
        accepted,
        createWindowMs: CREATE_WINDOW_MS,
      });
      // `Poll` carries the tallied UTxO and its `ProposalDatum`, not the round's
      // own `proposalId`/`votingEnd`: the NFT name is read off the proposal the
      // tally left, and voting ends a draft and a voting phase after `start_time`.
      const pollId = nftNameOf(poll.tallied, dao.proposalPolicy);
      const votingEnd =
        poll.datum.startTime +
        poll.datum.timingConfig.draftLength +
        poll.datum.timingConfig.votingLength;
      console.log(`  poll ${pollId} voted; voting ends ${asDate(votingEnd)}`);
      delegateHash = await accepted(
        `close the poll with the delegation certificate (pool ${pool.bech32})`,
        funder,
        await poll.closure(effect, (from) => [
          delegationCertificate({ stake, pool: pool.hex }),
          validity({ from }),
        ]),
      );
    } finally {
      await restorePhases();
    }

    // =====================================================================
    // 8. The acceptance read: the account route, not this run's own word
    // =====================================================================
    checks.scenario("the account route, read back off the chain");
    const after = await waitForAccount(
      provider,
      stakeAddress,
      (read) => read.poolId === pool.bech32 || read.poolId === pool.hex,
    );
    console.log("");
    console.log(`delegation tx: ${delegateHash}`);
    console.log(`GET accounts/${stakeAddress}`);
    console.log(`  ${after.raw.slice(0, 500)}`);
    checks.record(
      "GET /accounts/{stake address} reports the credential registered with the pool the poll committed",
      after.registered !== false &&
        (after.poolId === pool.bech32 || after.poolId === pool.hex),
      `registered ${after.registered}; active ${after.active}; pool_id ` +
        `${after.poolId ?? "(none)"} (committed ${pool.bech32} / ${pool.hex}); ` +
        `controlled ${after.controlled} lovelace; rewards ${after.rewards} - delegation ` +
        "state, not accrual: the ledger records the pool with the certificate, while " +
        "rewards settle at epoch boundaries and this account was delegated minutes ago",
    );

    // The treasury's own rules are untouched by any of it: the wallet still
    // holds its NFT and its tokens at the same base address.
    const walletUtxo = await walletUtxoNow(provider, deployed);
    const held = walletUtxo.output.amount
      .map(
        (asset) =>
          `${asset.unit === "lovelace" ? Number(asset.quantity) / 1e6 : asset.quantity} ` +
          `${asset.unit === "lovelace" ? "ADA" : asset.unit.slice(0, 12)}`,
      )
      .join(", ");
    checks.record(
      "the treasury is still at its own base address with its own stake credential",
      deserializeAddress(walletUtxo.output.address).stakeCredentialHash === stakeHash &&
        deserializeAddress(walletUtxo.output.address).scriptHash === deployed.walletHash,
      `${outRefKey(walletUtxo)} holds ${held}`,
    );
    return { flow: "preprod-delegate", checks: checks.checks };
  } catch (err) {
    return { flow: "preprod-delegate", checks: checks.checks, error: describeError(err) };
  }
}

/** The treasury's wallet UTxO as the chain holds it. */
async function walletUtxoNow(
  provider: YaciProvider,
  deployed: DeployedTreasury,
): Promise<UTxO> {
  const utxos = await provider.fetchAddressUTxOs(deployed.walletAddress);
  const utxo = utxos.find(
    (candidate) =>
      candidate.output.amount.some(
        (asset) => asset.unit === deployed.walletHash + WALLET_TOKEN_NAME,
      ) && candidate.output.plutusData !== undefined,
  );
  if (utxo === undefined) {
    throw new Error(`the treasury wallet is not at ${deployed.walletAddress}`);
  }
  return utxo;
}

/** CLI: run the flow, print every check, and exit non-zero on any failure. */
async function main(): Promise<void> {
  const report = await runDelegate();
  printReport(report);
  const { passed, failed } = counts(report);
  console.log("");
  console.log(`${passed} held, ${failed} did not`);
  if (failed > 0 || report.error !== undefined) process.exit(1);
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
