/**
 * The delegation round: registration, the authorising poll, and the closure
 * certificate.
 *
 * A treasury's stake credential is a script, so its pool is chosen by the DAO
 * and not by whoever holds a key: the credential's own `delegate` rule reads the
 * pool out of the poll it is handed, and the poll's option 0 is the delegation
 * effect's withdraw-0 - the script that re-checks the certificate against the
 * poll it closed. Both drivers run this one function: the local service's
 * `POST /api/daos/:id/delegate` route, and the browser's `delegateStake` entry
 * point.
 */

import {
  deserializePoolId,
  serializePoolId,
  validity,
} from "@meshsdk/core";

import {
  type Accepted,
  type Account,
  type ChainProvider,
  describeError,
  storeUrlOf,
} from "./chain.js";
import {
  delegationCertificate,
  delegationEffect,
  registerScriptCredential,
  rewardAddressOf,
  runPollRound,
  stakeRegistrationPart,
} from "./dao-round.js";
import { KEY_DEPOSIT, type TreasuryRef } from "./deploy.js";

/** The reward account a treasury's stake credential addresses, as the chain has it. */
interface AccountRead {
  registered: boolean;
  poolId: string | null;
}

/** `GET path` on the chain's Blockfrost-compatible port, as JSON. */
async function getJson<T>(provider: ChainProvider, path: string): Promise<T> {
  const url = `${storeUrlOf(provider)}${path}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok && res.status !== 404) {
    throw new Error(`${url} answered HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

/** `GET /accounts/{stake address}`, the route that says where a credential points. */
export async function readAccount(
  provider: ChainProvider,
  stakeAddress: string,
): Promise<AccountRead> {
  const body = await getJson<{ registered?: boolean; pool_id?: string | null }>(
    provider,
    `accounts/${stakeAddress}`,
  );
  return { registered: body.registered === true, poolId: body.pool_id ?? null };
}

/** Poll the account route until the credential reports one of `pools`, or the deadline. */
async function waitForPool(
  provider: ChainProvider,
  stakeAddress: string,
  pools: string[],
): Promise<AccountRead> {
  const deadline = Date.now() + 180_000;
  let read = await readAccount(provider, stakeAddress);
  while (!pools.includes(read.poolId ?? "") && Date.now() < deadline) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 5_000);
    await promise;
    read = await readAccount(provider, stakeAddress);
  }
  return read;
}

/**
 * The pool a delegation goes to when the caller names none.
 *
 * On a devnet the block producer is the registered pool: its cold key hash is
 * the latest block's slot leader. Off one, the pool list is read and the first
 * registered, ticker-carrying pool that has not announced a retirement wins - a
 * certificate naming an unregistered pool is refused by the ledger.
 */
export async function defaultPoolHex(provider: ChainProvider): Promise<string> {
  if (provider.devnet === true) {
    return (await provider.fetchLatestBlock()).slotLeader;
  }
  const list = await getJson<unknown>(provider, "pools?count=20");
  if (!Array.isArray(list)) throw new Error("the pool list is not a list");
  for (const id of (list as string[]).slice(0, 12)) {
    const meta = await getJson<{ ticker?: string | null }>(
      provider,
      `pools/${id}/metadata`,
    ).catch(() => ({}) as { ticker?: string | null });
    if ((meta.ticker ?? "") === "") continue;
    const pool = await getJson<{ retirement?: unknown[] }>(provider, `pools/${id}`);
    if ((pool.retirement ?? []).length === 0) return poolHexOf(id);
  }
  throw new Error("no registered, ticker-carrying pool without a retirement was found");
}

/** A pool id (`pool1...`) as the 28-byte cold key hash a certificate names. */
export function poolHexOf(poolId: string): string {
  const hex = poolId.startsWith("pool1") ? deserializePoolId(poolId) : poolId.toLowerCase();
  if (!/^[0-9a-f]{56}$/.test(hex)) {
    throw new Error(`not a pool id or a 56-hex cold key hash: ${poolId}`);
  }
  return hex;
}

/** Everything one delegation round needs. */
export interface DelegationRoundParams {
  provider: ChainProvider;
  /**
   * The treasury to delegate: the parts of it a delegation reads (its address,
   * its stake credential, the effect that authorises the pool, and the DAO the
   * poll runs against).
   */
  ref: Pick<
    TreasuryRef,
    "address" | "stakeCredential" | "stakeAddress" | "delegationEffectHash" | "dao"
  >;
  /** The pool's 28-byte cold key hash. */
  poolHex: string;
  /** Pays and signs every transaction, and registers the effects' reward accounts. */
  payer: Account;
  /** Pays, proposes and tallies the authorising poll. */
  proposer: Account;
  /** Casts the one vote. */
  voter: Account;
  /** Builds, signs and lands one transaction; returns its hash. */
  accepted: Accepted;
  createWindowMs?: number;
}

/**
 * Run the delegation: register the credential, poll the pool into force, and
 * close the poll with the certificate. Returns what the chain then reports.
 */
export async function delegationRound(
  p: DelegationRoundParams,
): Promise<{ stakeAddress: string; poolId: string }> {
  const provider = p.provider;
  const { stakeAddress, stakeCredential, delegationEffectHash } = p.ref;
  const poolHex = p.poolHex;
  const poolId = serializePoolId(poolHex);

  // 1. Registration is the credential's own `publish` rule, and the deployment
  //    already paid its deposit. It is therefore only *verified* here: Blockfrost
  //    answers `registered`, while Yaci Store answers every reward address alike
  //    (a 200 with zeros for one that never was), so the ledger's own refusal -
  //    the same one `registerScriptCredential` tolerates - is the only other
  //    signal there is.
  const before = await readAccount(provider, stakeAddress);
  if (!before.registered) {
    try {
      await p.accepted(
        `register the treasury's stake credential (RegisterCredential, ${KEY_DEPOSIT} lovelace)`,
        p.payer,
        [stakeRegistrationPart({ stake: stakeCredential, deposit: KEY_DEPOSIT })],
      );
    } catch (err) {
      if (!/StakeKeyRegistered/.test(describeError(err))) throw err;
    }
  }

  // 2. The delegation effect's withdraw-0 is what the poll's closure runs, and a
  //    withdraw-0 script only runs once its credential is registered.
  if (!(await readAccount(provider, rewardAddressOf(delegationEffectHash))).registered) {
    await registerScriptCredential(provider, p.payer, delegationEffectHash);
  }

  // 3. The poll: option 0 is the fixed delegation effect, option 1 the pool the
  //    credential reads back off the poll.
  const effect = delegationEffect(p.ref.dao.proposalPolicy);
  const poll = await runPollRound({
    provider,
    dao: p.ref.dao,
    proposer: p.proposer,
    voter: p.voter,
    results: [delegationEffectHash, poolHex],
    label: "delegation poll",
    accepted: p.accepted,
    ...(p.createWindowMs === undefined ? {} : { createWindowMs: p.createWindowMs }),
  });
  await p.accepted(
    `close the poll with the delegation certificate (pool ${poolId})`,
    p.payer,
    // Re-derived per attempt: the certificate's window is the poll's own.
    (nowMs) =>
      poll.closure(
        effect,
        (from) => [
          delegationCertificate({ stake: stakeCredential, pool: poolHex }),
          validity({ from }),
        ],
        nowMs,
      ),
  );

  // 4. The acceptance read: the account route, not this run's own word.
  const after = await waitForPool(provider, stakeAddress, [poolId, poolHex]);
  if (![poolId, poolHex].includes(after.poolId ?? "")) {
    throw new Error(
      `the delegation to ${poolId} did not land: the account route reports ` +
        `pool_id ${after.poolId ?? "(none)"}, registered ${after.registered}`,
    );
  }
  return { stakeAddress, poolId };
}
