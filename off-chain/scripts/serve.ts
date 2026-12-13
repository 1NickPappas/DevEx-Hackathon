/**
 * The DAO-creation service — a local HTTP interface onto a **real** treasury
 * deployment and the three steps a visitor takes against it.
 *
 *   POST /api/daos              deploy the whole stack for one configuration,
 *                               from the account `../.env`'s MNEMONIC derives;
 *                               201 with the real addresses and tx id, 400 for
 *                               a malformed body, 502 when the chain refused it
 *                               (or the network is not there to ask). The body
 *                               is **partial**: `{}` is valid and gets the demo
 *                               defaults (`demoDaoConfig`), and any field the
 *                               caller does name overrides its default.
 *   GET  /api/daos              everything it has deployed, from the store.
 *   POST /api/daos/:id/fund     deposit into that treasury, with the datum its
 *                               own validator requires → {txId, amountAda}.
 *   POST /api/daos/:id/propose  run one poll round to completion → {txIds,
 *                               status, winner?}.
 *   POST /api/daos/:id/delegate register the treasury's stake credential and
 *                               delegate it through its own rules → {txIds,
 *                               stakeAddress, poolId}.
 *
 * The deployment itself is `lib/deploy.ts` (`deployTreasury`), the same code
 * `assemble.ts` drives; the three steps drive the same flows the `preprod/` and
 * `treasury/` scripts do (`lib/deposit.ts`, `lib/dao-round.ts`). This file is
 * only transport, validation, serialization, the store and the per-DAO chain
 * plumbing. It never invents an address, a tx id or an id: every value it
 * answers with comes out of the deployment or the chain it just read.
 *
 * Two things the shape of this file is about:
 *
 *  - **Nothing here is instant, and nothing is idempotent.** A deployment
 *    submits ~ten transactions from one funder account, and each step submits
 *    several more, so two at once would fight over the funder's UTxOs. Every
 *    write therefore runs inside one process-wide queue (`serialize`), and the
 *    store is written by atomic rename, so a reader never sees a half-written
 *    file.
 *  - **A refused transaction is a feature.** Bodies are validated only
 *    structurally; the settings validator's own datum check (a sub-floor apply
 *    delay, an out-of-band fee rate), the bounds' own parameter checks and every
 *    script's rules are left to the chain, and a refusal is surfaced as a 502
 *    naming the script that refused. Nothing is retried blindly: the ledger's
 *    answer is the answer.
 *
 * Run it with `just -f off-chain/Justfile serve` (see `.agents/standards.md`).
 * The devnet owns 8080/1337/10000/3001; this service owns **8787**.
 */

import { readFile, rename, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  lovelaceSpendingPeriodLimitScript,
  proposeParts,
  SETTINGS_TOKEN_NAME,
} from "@contracts-library/meshjs";
import {
  deserializeAddress,
  deserializePoolId,
  MeshWallet,
  output,
  type PartsInput,
  pubKeyAddress,
  resolveScriptHash,
  serializeAddressObj,
  serializePoolId,
  validity,
} from "@meshsdk/core";

import { decodeSettingsDatum, toMeshData } from "./lib/chain-recover.js";
import {
  adoptTreasury,
  type DaoConfig,
  type DeployedTreasury,
  type DeploymentAddresses,
  classifyFailure,
  demoDaoConfig,
  deployTreasury,
  KEY_DEPOSIT,
  mergeDaoConfig,
  parseDaoConfig,
  treasurySettingsData,
  WALLET_TOKEN_NAME,
} from "./lib/deploy.js";
import {
  delegationCertificate,
  delegationEffect,
  fundStakeToken,
  registerScriptCredential,
  rewardAddressOf,
  runPollRound,
  stakeRegistrationPart,
  useValidator,
} from "./lib/dao-round.js";
import {
  type Account,
  buildWith,
  devnetEpochMs,
  devnetFunder,
  describeError,
  fundedAccount,
  landTx,
  makeProvider,
  NETWORK_ID,
  NETWORK_NAME,
  ON_DEVNET,
  STORE_URL,
  STORE_URL_DISPLAY,
  spendableUtxos,
  type YaciProvider,
} from "./lib/devnet.js";
import { depositInto } from "./lib/deposit.js";
import { treasuryKeys, writeEnv } from "./lib/treasury-env.js";
import { VENUES, type VenueProfile } from "./venue/venues.js";

/** The port the interface is fixed at (the devnet owns 8080/1337/10000/3001). */
const PORT = Number(process.env.DEPLOY_PORT ?? process.env.PORT ?? 8787);
/**
 * The browser origins allowed to call this service, comma-separated from
 * `DEPLOY_CORS_ORIGINS` (or `../.env`). The default is local development; the
 * published UI is a GitHub Pages origin, so a deployment that serves it names
 * that origin here rather than this file hard-coding one machine's host.
 */
const ALLOWED_ORIGINS = (
  process.env.DEPLOY_CORS_ORIGINS ?? "http://localhost:5173,http://127.0.0.1:5173"
)
  .split(",")
  .map((origin) => origin.trim())
  .filter((origin) => origin !== "");
/** The store: created DAOs, as JSON. Gitignored — one file per network, so a
 * preprod run never lists local devnet deployments as its own. */
const STORE_PATH =
  process.env.DAOS_FILE ??
  join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    ON_DEVNET ? ".daos.json" : ".daos-preprod.json",
  );
/** A body larger than this is not a DAO configuration. */
const MAX_BODY_BYTES = 1_000_000;
/** How the service names the chain it deploys to, in logs and in refusals. */
const CHAIN = ON_DEVNET ? "the local devnet" : `the ${NETWORK_NAME} chain`;
/** Lovelace a `POST /api/daos/:id/fund` deposits when the body names no amount. */
const DEMO_DEPOSIT_ADA = 5;
/** The staked-token quantity the poll's two positions are funded with. */
const POLL_STAKE = 1_000_000n;
/**
 * How far ahead of the chain's tip a poll's `start_time` sits, in ms - the
 * create transaction's validity upper bound. The devnet's default (8 s, in
 * `dao-round.ts`) is right where the tip is the block just offered; a public
 * network produces a block every ~20 s and its tip is that old, so a window that
 * short can expire before the create lands.
 */
const CREATE_WINDOW_MS = ON_DEVNET ? undefined : 120_000;

/** One deployment as the service reports (and stores) it. */
export interface DaoRecord {
  id: string;
  createdAt: string;
  txId: string;
  network: string;
  params: DaoConfig;
  addresses: DeploymentAddresses;
  /** The address every deployment transaction was paid from. */
  funder: string;
}

/** The devnet could not be reached at all — distinct from the chain refusing. */
class DevnetUnreachable extends Error {
  constructor(
    readonly endpoint: string,
    readonly cause: string,
  ) {
    super(`${CHAIN} is unreachable at ${STORE_URL_DISPLAY}`);
  }
}

/** A body the service refuses before anything reaches the chain. */
class BadRequest extends Error {
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
  }
}

/** No such deployment in the store. */
class NotFound extends Error {}

// ------------------------------------------------------------------- the chain

/**
 * The chain seam, one per process: the provider is stateless, and every request
 * pays from the same account (the MNEMONIC `../.env` derives), so the funder is
 * resolved once and reused - two deployments paid from two accounts would not
 * collide, but they would also not be the one account the store reports.
 */
const PROVIDER: YaciProvider = makeProvider();
let funderOnce: Promise<Account> | null = null;

function funderAccount(): Promise<Account> {
  funderOnce ??= devnetFunder(PROVIDER);
  return funderOnce;
}

// ------------------------------------------------------------------- the store

/** Every record the store holds; an absent file is an empty directory. */
async function loadDaos(): Promise<DaoRecord[]> {
  let text: string;
  try {
    text = await readFile(STORE_PATH, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) {
    throw new Error(`${STORE_PATH} does not hold a JSON array of DAOs`);
  }
  return parsed as DaoRecord[];
}

/** Replace the store atomically, so a concurrent GET never reads a partial file. */
async function saveDaos(daos: DaoRecord[]): Promise<void> {
  const temporary = `${STORE_PATH}.tmp`;
  await writeFile(temporary, `${JSON.stringify(daos, null, 2)}\n`, "utf8");
  await rename(temporary, STORE_PATH);
}

/** The record `id` names, or a 404. */
async function loadDao(id: string): Promise<DaoRecord> {
  const record = (await loadDaos()).find((dao) => dao.id === id);
  if (record === undefined) {
    throw new NotFound(`no deployment with id ${id} in ${STORE_PATH}`);
  }
  return record;
}

/** A stable, URL-safe id derived from the deployment's own transaction. */
function daoId(txId: string, taken: Set<string>): string {
  for (const length of [12, 16, 20, 32, 64]) {
    const id = `dao-${txId.slice(0, length)}`;
    if (!taken.has(id)) return id;
  }
  return `dao-${txId}`;
}

// -------------------------------------------------------------- serialization

/**
 * Run writes one at a time, in arrival order. A deployment and every step after
 * it spend the funder's UTxOs, so two at once would double-spend them; the queue
 * is the whole concurrency story (and the store is written inside it).
 */
let queue: Promise<unknown> = Promise.resolve();

function serialize<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work, work);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// ---------------------------------------------------------------- the deploy

/** Fail unless the chain answers — naming the endpoint that did not, key-free. */
async function requireDevnet(): Promise<void> {
  const endpoint = `${STORE_URL}blocks/latest`;
  try {
    const res = await fetch(endpoint, { signal: AbortSignal.timeout(5_000) });
    if (res.ok) return;
    throw new DevnetUnreachable(endpoint, `HTTP ${res.status}`);
  } catch (err) {
    if (err instanceof DevnetUnreachable) throw err;
    throw new DevnetUnreachable(endpoint, describeError(err));
  }
}

/** Deploy one DAO and record it. Runs inside the queue. */
async function createDao(config: DaoConfig): Promise<DaoRecord> {
  await requireDevnet();
  const deployed = await deployTreasury(config, {
    provider: PROVIDER,
    funder: await funderAccount(),
    log: (message) => console.log(`[deploy]${message.replace(/^\s+/, " ")}`),
  });
  const daos = await loadDaos();
  const record: DaoRecord = {
    id: daoId(deployed.mintTx, new Set(daos.map((dao) => dao.id))),
    createdAt: new Date().toISOString(),
    txId: deployed.mintTx,
    network: NETWORK_NAME,
    params: config,
    addresses: deployed.addresses,
    funder: deployed.funder.address,
  };
  await saveDaos([...daos, record]);
  // The service writes this, not the client: a client can time out while the
  // deployment is still finishing (it did, on the first real preprod run), and
  // the record of what was built must not go with it.
  try {
    writeEnv(treasuryKeys(record, record.funder));
    console.log(`[deploy] recorded ${record.id} in .env`);
  } catch (err) {
    // A deployment that landed is not undone by a failed note about it.
    console.error(`[deploy] could not write .env: ${describeError(err)}`);
  }
  return record;
}

// ------------------------------------------------------------ the three steps

/**
 * Rebuild a recorded deployment off the chain from the configuration the store
 * holds — the same `adoptTreasury` the preprod flows use, so every script,
 * address and instance this file then drives is the one the chain actually has,
 * not a re-derivation that could disagree with it.
 */
async function adopt(record: DaoRecord): Promise<DeployedTreasury> {
  await requireDevnet();
  const deployed = await adoptTreasury(record.params, {
    provider: PROVIDER,
    funder: await funderAccount(),
    interval: await devnetEpochMs(),
    log: (message) => console.log(`[${record.id}]${message.replace(/^\s+/, " ")}`),
  });
  if (deployed === null || deployed.addresses.wallet !== record.addresses.wallet) {
    throw new BadRequest(
      `the deployment ${record.id} could not be rebuilt from its configuration on ${CHAIN}`,
      `the store records the treasury at ${record.addresses.wallet}; rebuilding its scripts ` +
        "from the recorded parameters produced a different one",
    );
  }
  return deployed;
}

/** A key account the poll can own a stake position with: brewed, never stored. */
async function brewAccount(): Promise<Account> {
  const wallet = new MeshWallet({
    networkId: NETWORK_ID,
    fetcher: PROVIDER,
    submitter: PROVIDER,
    key: { type: "mnemonic", words: MeshWallet.brew() as string[] },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  const { pubKeyHash } = deserializeAddress(address);
  return {
    wallet,
    address,
    keyHash: pubKeyHash,
    enterpriseAddress: serializeAddressObj(pubKeyAddress(pubKeyHash), NETWORK_ID),
  };
}

/**
 * The two throwaway keys a poll round opens its stake positions from.
 *
 * Two, not one: `openProposalRound` opens a position for the proposer and one
 * for the voter, and each position's seed is read from the owner's own UTxO set
 * — one account twice picks the same seed, and the second position double-spends
 * it. Every flow in this repo uses two.
 *
 * On a devnet they are brewed and topped up from its faucet; off one there is no
 * faucet, so they are brewed and paid from the funder.
 */
async function pollAccounts(): Promise<{ proposer: Account; voter: Account }> {
  if (ON_DEVNET) {
    return {
      proposer: await fundedAccount(PROVIDER, [10_000]),
      voter: await fundedAccount(PROVIDER, [10_000]),
    };
  }
  const [proposer, voter] = [await brewAccount(), await brewAccount()];
  const funder = await funderAccount();
  const topUp = 20n * 1_000_000n;
  await landTx(
    PROVIDER,
    "fund the poll's proposer and voter",
    async () =>
      buildWith(
        PROVIDER,
        funder,
        [proposer, voter].map((account) =>
          output({
            address: account.address,
            value: [{ unit: "lovelace", quantity: topUp.toString() }],
          }),
        ),
        spendableUtxos(await PROVIDER.fetchAddressUTxOs(funder.address)),
      ),
    [funder],
    (message) => console.log(`[poll] ${message}`),
  );
  return { proposer, voter };
}

/** Both poll participants staked, so `openProposalRound` can open its positions. */
async function stakeForPoll(): Promise<{ proposer: Account; voter: Account }> {
  const accounts = await pollAccounts();
  await fundStakeToken(PROVIDER, accounts.proposer, POLL_STAKE);
  await fundStakeToken(PROVIDER, accounts.voter, POLL_STAKE);
  return accounts;
}

/** The pool a delegation goes to when the body names none. */
async function defaultPoolHex(): Promise<string> {
  // On a devnet the block producer is the registered pool: its cold key hash is
  // the latest block's slot leader. Off one, the pool list is read and the first
  // registered, ticker-carrying pool that has not announced a retirement wins -
  // a certificate naming an unregistered pool is refused by the ledger.
  if (ON_DEVNET) return (await PROVIDER.fetchLatestBlock()).slotLeader;
  const list = await getJson<unknown>(`${STORE_URL}pools?count=20`);
  if (!Array.isArray(list)) throw new Error("the pool list is not a list");
  for (const id of list.slice(0, 12) as string[]) {
    const meta = await getJson<{ ticker?: string | null }>(
      `${STORE_URL}pools/${id}/metadata`,
    ).catch(() => ({}) as { ticker?: string | null });
    if ((meta.ticker ?? "") === "") continue;
    const hex = deserializePoolId(id);
    const pool = await getJson<{ retirement?: unknown[] }>(`${STORE_URL}pools/${id}`);
    if ((pool.retirement ?? []).length === 0) return hex;
  }
  throw new Error("no registered, ticker-carrying pool without a retirement was found");
}

/** `GET url` as JSON; a 404 is an answer (an absent pool), not a failure. */
async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok && res.status !== 404) {
    throw new Error(`${url} answered HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

/** The pool the certificate names, as a 28-byte cold key hash. */
function poolHexOf(poolId: string): string {
  const hex = poolId.startsWith("pool1") ? deserializePoolId(poolId) : poolId.toLowerCase();
  if (!/^[0-9a-f]{56}$/.test(hex)) {
    throw new BadRequest(
      "poolId must be a pool1... id or a 56-hex cold key hash",
      `got ${JSON.stringify(poolId)}`,
    );
  }
  return hex;
}

/** The reward account a treasury's stake credential addresses, as the chain has it. */
interface AccountRead {
  registered: boolean;
  poolId: string | null;
}

/** `GET /accounts/{stake address}`, retried while the port answers with nothing. */
async function readAccount(stakeAddress: string): Promise<AccountRead> {
  const body = await getJson<{ registered?: boolean; pool_id?: string | null }>(
    `${STORE_URL}accounts/${stakeAddress}`,
  );
  return { registered: body.registered === true, poolId: body.pool_id ?? null };
}

/** Poll the account route until the credential reports `pool`, or the deadline. */
async function waitForPool(stakeAddress: string, pools: string[]): Promise<AccountRead> {
  const deadline = Date.now() + 180_000;
  let read = await readAccount(stakeAddress);
  while (!pools.includes(read.poolId ?? "") && Date.now() < deadline) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 5_000);
    await promise;
    read = await readAccount(stakeAddress);
  }
  return read;
}

/** `POST /api/daos/:id/fund`: the deposit path, in the datum the treasury needs. */
async function routeFund(
  record: DaoRecord,
  body: Record<string, unknown>,
): Promise<{ txId: string; amountAda: number }> {
  const amountAda = body.amountAda === undefined ? DEMO_DEPOSIT_ADA : body.amountAda;
  if (typeof amountAda !== "number" || !Number.isFinite(amountAda) || amountAda <= 0) {
    throw new BadRequest(
      "amountAda must be a positive number of ADA",
      `got ${JSON.stringify(amountAda)}`,
    );
  }
  const funder = await funderAccount();
  const txId = await depositInto({
    provider: PROVIDER,
    payer: funder,
    walletAddress: record.addresses.wallet,
    amount: BigInt(Math.round(amountAda * 1_000_000)),
    log: (message) => console.log(`[${record.id}] ${message}`),
  });
  return { txId, amountAda };
}

/**
 * `POST /api/daos/:id/propose`: one poll round, start to finish.
 *
 * A poll's `results` is its immutable subject, and the **winner** is the script
 * bound to option 0 - the proposal validator refuses to close a poll that
 * cleared `execute` unless that script's withdraw-0 is in the closing
 * transaction (`validate_end_proposal`), and the script itself re-checks the
 * declaration (`am_i_the_winner`). So the round commits the poll's subject at
 * option 1 (the venue's order script, or the new cap's bound script) and an
 * executable **bounds effect** at option 0.
 *
 * What that effect can execute here is fixed by the deployment, and the honest
 * answer is narrow: the only settings instance a closed poll can write is the
 * treasury's **fee terms** (`treasury_settings`), whose `propose_auth` is the
 * funder's own key - a `Propose` there is satisfied by the signature the closure
 * already carries. The wallet config's `propose_auth` is the deployment's own
 * effect, pinned to the value that instance already holds, and
 * `settings.validate_propose` refuses `next == current`; a spending bound
 * (a cap, the recipient allow-list) is a per-instance *parameter* of a wallet
 * spender, so changing one is a governed `UpdatePermissions` on the wallet, not
 * a settings write. The closure therefore queues a new fee rate behind the same
 * timelock, and the poll's `results` carry the subject it decided.
 */
async function routePropose(
  record: DaoRecord,
  body: Record<string, unknown>,
): Promise<{ txIds: string[]; status: string; winner?: string }> {
  const kind = body.kind;
  if (kind !== "venue" && kind !== "cap") {
    throw new BadRequest(
      'kind must be "venue" or "cap"',
      `got ${JSON.stringify(kind)}`,
    );
  }
  const deployed = await adopt(record);
  const txIds: string[] = [];
  const accepted = async (
    label: string,
    payer: Account,
    parts: PartsInput,
  ): Promise<string> => {
    const hash = await landTx(
      PROVIDER,
      label,
      async () =>
        buildWith(
          PROVIDER,
          payer,
          parts,
          spendableUtxos(await PROVIDER.fetchAddressUTxOs(payer.address)),
        ),
      [payer],
      (message) => console.log(`[${record.id}] ${message}`),
    );
    txIds.push(hash);
    return hash;
  };

  const subject =
    kind === "venue"
      ? venueProfileOf(body.venue).orderScriptHash
      : capBoundHash(record, deployed, body.adaCap);

  // The executable winner: a `treasury_bounds_effect` pinned to the value the
  // poll adopts, on the instance whose `propose_auth` the closure satisfies.
  // Its own `proposes_expected` then binds the closing transaction to exactly
  // that value, so a poll cannot close by queueing something else.
  const nextRateBps = record.params.feeBps === 0 ? 100 : Math.max(0, record.params.feeBps - 50);
  const newTerms = treasurySettingsData(
    deployed.settings.applyDelayMs,
    { kind: "key", hash: record.params.feeBeneficiary },
    nextRateBps,
  );
  const effect = useValidator("treasury_bounds_effect.withdraw", [
    deployed.dao.proposalPolicy,
    SETTINGS_TOKEN_NAME,
    newTerms,
  ]);
  const effectHash = resolveScriptHash(effect.code, effect.version);
  // A withdraw-0 script only runs once its reward account exists. The effect is
  // built here, so nothing registered it at deployment.
  await registerScriptCredential(PROVIDER, await funderAccount(), effectHash);

  const { proposer, voter } = await stakeForPoll();
  const poll = await runPollRound({
    provider: PROVIDER,
    dao: deployed.dao,
    proposer,
    voter,
    // Option 0 is the executable winner; option 1 is the commitment the poll is
    // about (the venue's order script, or the new cap's bound script).
    results: [effectHash, subject],
    label: `${kind} poll`,
    accepted,
    ...(CREATE_WINDOW_MS === undefined ? {} : { createWindowMs: CREATE_WINDOW_MS }),
  });
  const termsDatum = decodeSettingsDatum(deployed.settings.utxo.output.plutusData);
  if (termsDatum === null) {
    throw new BadRequest(
      `the fee-terms instance of ${record.id} carries no settings datum`,
      `nothing to propose against at ${deployed.settings.address}`,
    );
  }
  await accepted(
    `close the ${kind} poll (winner = the bounds effect ${effectHash.slice(0, 12)}...) ` +
      `and Propose a ${record.params.feeBps} -> ${nextRateBps} bps fee rate`,
    await funderAccount(),
    await poll.closure(effect, (from) => [
      proposeParts({
        script: deployed.settings.script,
        settingsUtxo: deployed.settings.utxo,
        datum: {
          current: toMeshData(termsDatum.current),
          next: null,
          nextApply: null,
        },
        newValue: newTerms,
        validFrom: from,
        // The instance pins `propose_auth = the funder's own key`, so the
        // signature this transaction already carries is what authorises it.
        proposeAuth: { kind: "key", hash: record.params.feeBeneficiary },
        applyDelay: deployed.settings.applyDelayMs,
        // The library's default window (30 s) is a block and a half on a public
        // network - a rebuild cannot help a transaction whose own range expired.
        ttlMs: ON_DEVNET ? 30_000 : 300_000,
      }),
    ]),
  );
  return { txIds, status: "closed", winner: effectHash };
}

/** The venue a `kind: "venue"` poll adopts: the named one, or the repo's default. */
function venueProfileOf(name: unknown): VenueProfile {
  const wanted = typeof name === "string" ? name.trim().toLowerCase() : "";
  const named = VENUES.find((venue) => venue.id.toLowerCase() === wanted);
  if (named !== undefined) return named;
  // The UI's own label ("SundaeSwap") names the worked example rather than a
  // profile id; the default profile is the repo's, and a deployment on this
  // chain uses its order address.
  return VENUES[0]!;
}

/** The bound script a `kind: "cap"` poll commits as the new ADA epoch cap. */
function capBoundHash(
  record: DaoRecord,
  deployed: DeployedTreasury,
  adaCap: unknown,
): string {
  const cap = adaCap === undefined ? record.params.adaCap : adaCap;
  if (typeof cap !== "number" || !Number.isInteger(cap) || cap < 0) {
    throw new BadRequest(
      "adaCap must be a non-negative integer number of lovelace",
      `got ${JSON.stringify(adaCap)}`,
    );
  }
  const bound = lovelaceSpendingPeriodLimitScript({
    wallet: { kind: "script", hash: deployed.walletHash },
    walletTokenName: WALLET_TOKEN_NAME,
    interval: deployed.interval,
    maxSpend: cap,
  });
  return resolveScriptHash(bound.code, bound.version);
}

/**
 * `POST /api/daos/:id/delegate`: registration, the authorising poll and the
 * closure certificate - the sequence `scripts/preprod/delegate.ts` runs, against
 * the treasury this service deployed.
 */
async function routeDelegate(
  record: DaoRecord,
  body: Record<string, unknown>,
): Promise<{ txIds: string[]; stakeAddress: string; poolId: string }> {
  const deployed = await adopt(record);
  const funder = await funderAccount();
  const txIds: string[] = [];
  const accepted = async (
    label: string,
    payer: Account,
    parts: PartsInput,
  ): Promise<string> => {
    const hash = await landTx(
      PROVIDER,
      label,
      async () =>
        buildWith(
          PROVIDER,
          payer,
          parts,
          spendableUtxos(await PROVIDER.fetchAddressUTxOs(payer.address)),
        ),
      [payer],
      (message) => console.log(`[${record.id}] ${message}`),
    );
    txIds.push(hash);
    return hash;
  };

  const requestedPool = body.poolId;
  if (requestedPool !== undefined && typeof requestedPool !== "string") {
    throw new BadRequest("poolId must be a string", `got ${JSON.stringify(requestedPool)}`);
  }
  const poolHex = requestedPool === undefined ? await defaultPoolHex() : poolHexOf(requestedPool);
  const poolId = serializePoolId(poolHex);

  // 1. Registration is the credential's own `publish` rule, and the deployment
  //    already paid its deposit. It is therefore only *verified* here: Blockfrost
  //    answers `registered`, while Yaci Store answers every reward address alike
  //    (a 200 with zeros for one that never was), so the ledger's own refusal -
  //    the same one `registerScriptCredential` tolerates - is the only other
  //    signal there is.
  const before = await readAccount(deployed.stakeAddress);
  if (!before.registered) {
    try {
      await accepted(
        `register the treasury's stake credential (RegisterCredential, ${KEY_DEPOSIT} lovelace)`,
        funder,
        [stakeRegistrationPart({ stake: deployed.stakeCredential, deposit: KEY_DEPOSIT })],
      );
    } catch (err) {
      if (!/StakeKeyRegistered/.test(describeError(err))) throw err;
      console.log(`[${record.id}] the stake credential is already registered`);
    }
  }

  // 2. The delegation effect's withdraw-0 is what the poll's closure runs, and a
  //    withdraw-0 script only runs once its credential is registered. The
  //    deployment registers it; the account route is what says whether it still
  //    is (the ledger refuses a second registration of the same credential).
  if (!(await readAccount(rewardAddressOf(deployed.delegationEffectHash))).registered) {
    await registerScriptCredential(PROVIDER, funder, deployed.delegationEffectHash);
  }

  // 3. The poll: option 0 is the fixed delegation effect, option 1 the pool the
  //    credential reads back off the poll.
  const effect = delegationEffect(deployed.dao.proposalPolicy);
  const { proposer, voter } = await stakeForPoll();
  const poll = await runPollRound({
    provider: PROVIDER,
    dao: deployed.dao,
    proposer,
    voter,
    results: [deployed.delegationEffectHash, poolHex],
    label: "delegation poll",
    accepted,
    ...(CREATE_WINDOW_MS === undefined ? {} : { createWindowMs: CREATE_WINDOW_MS }),
  });
  await accepted(
    `close the poll with the delegation certificate (pool ${poolId})`,
    funder,
    await poll.closure(effect, (from) => [
      delegationCertificate({ stake: deployed.stakeCredential, pool: poolHex }),
      validity({ from }),
    ]),
  );

  // 4. The acceptance read: the account route, not this run's own word.
  const after = await waitForPool(deployed.stakeAddress, [poolId, poolHex]);
  if (![poolId, poolHex].includes(after.poolId ?? "")) {
    throw new BadRequest(
      `the delegation to ${poolId} did not land`,
      `GET accounts/${deployed.stakeAddress} -> pool_id ${after.poolId ?? "(none)"}, ` +
        `registered ${after.registered}`,
    );
  }
  return { txIds, stakeAddress: deployed.stakeAddress, poolId };
}

// ------------------------------------------------------------------ transport

function corsHeaders(origin: string | undefined): Record<string, string> {
  const allowed =
    origin !== undefined && ALLOWED_ORIGINS.includes(origin)
      ? origin
      : (ALLOWED_ORIGINS[0] ?? "http://localhost:5173");
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type",
    Vary: "Origin",
  };
}

function send(
  res: ServerResponse,
  status: number,
  payload: unknown,
  origin: string | undefined,
): void {
  const body = status === 204 ? "" : JSON.stringify(payload);
  res.writeHead(status, {
    ...corsHeaders(origin),
    ...(body === "" ? {} : { "Content-Type": "application/json" }),
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

/** The request body, as text, refused when it is not a plausible configuration. */
async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new BadRequest("the body is too large", `${size} bytes > ${MAX_BODY_BYTES}`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The request body as an object; an absent or empty body is `{}`. */
function parseJsonObject(body: string): Record<string, unknown> {
  if (body.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (err) {
    throw new BadRequest("the body must be valid JSON", describeError(err));
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new BadRequest("the body must be a JSON object", `got ${JSON.stringify(parsed)}`);
  }
  return parsed as Record<string, unknown>;
}

/** `POST /api/daos`: validate the partial body, fill the demo defaults, deploy. */
async function handlePost(body: string): Promise<DaoRecord> {
  const parsed = parseDaoConfig(parseJsonObject(body));
  if (!parsed.ok) throw new BadRequest(parsed.error, parsed.detail);
  const { keyHash, address } = await funderAccount();
  const merged = mergeDaoConfig(demoDaoConfig({ keyHash, address }), parsed.config);
  if (!merged.ok) throw new BadRequest(merged.error, merged.detail);
  return serialize(() => createDao(merged.config));
}

/** The failure the chain (or the transport to it) produced, as the API reports it. */
function refusalPayload(err: unknown): {
  status: number;
  payload: { error: string; detail?: string; refusedBy?: string };
} {
  if (err instanceof DevnetUnreachable) {
    return {
      status: 502,
      payload: { error: err.message, detail: err.cause },
    };
  }
  const failure = classifyFailure(err);
  if (failure.isScriptRefusal) {
    return {
      status: 502,
      payload: {
        error: `${CHAIN} refused the transaction`,
        detail: failure.message,
        ...(failure.refusedBy === undefined ? {} : { refusedBy: failure.refusedBy }),
      },
    };
  }
  return {
    status: 502,
    payload: {
      error: `the request failed against ${CHAIN} (${STORE_URL_DISPLAY})`,
      detail: failure.message,
    },
  };
}

/** One `POST /api/daos/:id/<step>`: run `work` inside the queue, or refuse. */
async function step(
  res: ServerResponse,
  origin: string | undefined,
  id: string,
  work: (record: DaoRecord, body: Record<string, unknown>) => Promise<unknown>,
  body: string,
): Promise<void> {
  try {
    const parsed = parseJsonObject(body);
    const record = await loadDao(id);
    send(res, 200, await serialize(() => work(record, parsed)), origin);
  } catch (err) {
    if (err instanceof BadRequest) {
      send(
        res,
        400,
        { error: err.message, ...(err.detail === undefined ? {} : { detail: err.detail }) },
        origin,
      );
      return;
    }
    if (err instanceof NotFound) {
      send(res, 404, { error: err.message }, origin);
      return;
    }
    const refusal = refusalPayload(err);
    console.error(`[step] failed: ${describeError(err)}`);
    send(res, refusal.status, refusal.payload, origin);
  }
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const origin = req.headers.origin;
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (req.method === "OPTIONS") {
    send(res, 204, undefined, origin);
    return;
  }

  if (path === "/api/daos") {
    if (req.method === "GET") {
      send(res, 200, { daos: await loadDaos() }, origin);
      return;
    }
    if (req.method === "POST") {
      try {
        send(res, 201, await handlePost(await readBody(req)), origin);
      } catch (err) {
        if (err instanceof BadRequest) {
          send(
            res,
            400,
            { error: err.message, ...(err.detail === undefined ? {} : { detail: err.detail }) },
            origin,
          );
          return;
        }
        const refusal = refusalPayload(err);
        console.error(`[deploy] failed: ${describeError(err)}`);
        send(res, refusal.status, refusal.payload, origin);
      }
      return;
    }
    send(res, 405, { error: `${req.method} is not allowed on ${path}` }, origin);
    return;
  }

  // The three walkthrough steps, each one write on one deployment.
  const stepMatch = /^\/api\/daos\/([^/]+)\/(fund|propose|delegate)$/.exec(path);
  if (stepMatch !== null) {
    const [, id, what] = stepMatch;
    if (req.method !== "POST") {
      send(res, 405, { error: `${req.method} is not allowed on ${path}` }, origin);
      return;
    }
    const body = await readBody(req);
    if (what === "fund") {
      await step(res, origin, id!, (record, parsed) => routeFund(record, parsed), body);
      return;
    }
    if (what === "propose") {
      await step(res, origin, id!, (record, parsed) => routePropose(record, parsed), body);
      return;
    }
    await step(res, origin, id!, (record, parsed) => routeDelegate(record, parsed), body);
    return;
  }

  // What this service is pointed at, for the UI to say before it deploys
  // anything: the network name and whether it is a local devnet. No URL and no
  // key — the preprod endpoint carries its key in the host.
  if (path === "/api/network" && req.method === "GET") {
    send(res, 200, { network: NETWORK_NAME, onDevnet: ON_DEVNET }, origin);
    return;
  }

  send(res, 404, { error: `no such route: ${path}` }, origin);
}

/** Start the service. */
export function startService(): Server {
  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      send(res, 500, { error: "the service failed", detail: describeError(err) }, req.headers.origin);
    });
  });
  server.listen(PORT, () => {
    console.log(`DAO creation service on http://localhost:${PORT}`);
    console.log(`  network: ${NETWORK_NAME}`);
    console.log(`  store:   ${STORE_PATH}`);
    console.log(`  chain:   ${STORE_URL_DISPLAY}`);
    console.log(`  CORS:    ${ALLOWED_ORIGINS.join(", ")}`);
    void requireDevnet().then(
      () => console.log(`  ${CHAIN} answers; POST /api/daos will deploy to it`),
      (err: unknown) =>
        console.warn(
          `  the devnet does NOT answer (${describeError(err)}); POST /api/daos will answer 502`,
        ),
    );
  });
  return server;
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  startService();
}
