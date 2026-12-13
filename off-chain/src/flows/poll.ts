/**
 * The poll round a treasury's fee terms change runs through.
 *
 * A poll's `results` is its immutable subject, and its **winner** is the script
 * bound to option 0: the proposal validator refuses to close a poll that cleared
 * `execute` unless that script's withdraw-0 is in the closing transaction
 * (`validate_end_proposal`), and the script itself re-checks the declaration
 * (`am_i_the_winner`). So a round commits the poll's subject at option 1 and an
 * executable **bounds effect** at option 0.
 *
 * What that effect can execute is fixed by the deployment, and the honest answer
 * is narrow: the only settings instance a closed poll can write is the
 * treasury's **fee terms** (`treasury_settings`), whose `propose_auth` is the
 * deploying key - a `Propose` there is satisfied by the signature the closure
 * already carries. The wallet config's `propose_auth` is the deployment's own
 * effect, pinned to the value that instance already holds, and
 * `settings.validate_propose` refuses `next == current`; a spending bound (a cap,
 * the recipient allow-list) is a per-instance *parameter* of a wallet spender, so
 * changing one is a governed `UpdatePermissions` on the wallet, not a settings
 * write. The closure therefore queues a new fee rate behind the same timelock,
 * and the poll's `results` carry the subject it decided.
 *
 * Both drivers run this one function: the local service's `POST /api/daos/:id/propose`
 * route, and the browser's `runPollRound` entry point.
 */

import { proposeParts, SETTINGS_TOKEN_NAME } from "@contracts-library/meshjs";
import {
  type Data,
  type PlutusScript,
  resolveScriptHash,
  type UTxO,
} from "@meshsdk/core";

import { type SettingsDatumValue, toMeshData } from "./chain-recover.js";
import { type Accepted, type Account, type ChainProvider } from "./chain.js";
import {
  type DaoStack,
  registerScriptCredential,
  runPollRound,
  useValidator,
} from "./dao-round.js";
import { treasurySettingsData } from "./deploy.js";

/** Everything one fee-terms poll round needs. */
export interface TermsRoundParams {
  provider: ChainProvider;
  /** The DAO the treasury answers to. */
  dao: DaoStack;
  /** The fee-terms instance the closure writes. */
  settings: {
    script: PlutusScript;
    address: string;
    utxo: UTxO;
    applyDelayMs: number;
  };
  /** The instance's own datum, as the chain holds it (the closure re-encodes it). */
  settingsDatum: SettingsDatumValue;
  /** The terms the instance holds now. */
  terms: { beneficiary: string; rateBps: number };
  /** The rate the poll adopts, in basis points. */
  nextRateBps: number;
  /** The commitment the poll is about: a venue's order script, or a new cap's bound. */
  subject: string;
  label: string;
  /** Pays and takes the change for every transaction; proposes and tallies. */
  proposer: Account;
  /** Casts the one vote. */
  voter: Account;
  /** Registers the winner effect's reward account (the deployment's own payer). */
  registrar: Account;
  /**
   * Pays and signs the closing `Propose`.
   *
   * The instance authorises a `Propose` by its own `propose_auth`, so this is
   * the account that key belongs to - which is not necessarily the one that
   * opened the poll. A single-wallet driver passes its one account for every
   * role.
   */
  closer: Account;
  /** Builds, signs and lands one transaction; returns its hash. */
  accepted: Accepted;
  /** How far ahead of the tip the proposal's `start_time` sits, in ms. */
  createWindowMs?: number;
  /** The `Propose`'s own validity window, in ms. */
  ttlMs: number;
}

/**
 * Run one fee-terms poll round to completion, and return the script hash the
 * poll committed at option 0 - the executable winner.
 */
export async function termsPollRound(p: TermsRoundParams): Promise<string> {
  const newTerms: Data = treasurySettingsData(
    p.settings.applyDelayMs,
    { kind: "key", hash: p.terms.beneficiary },
    p.nextRateBps,
  );
  const effect = useValidator("treasury_bounds_effect.withdraw", [
    p.dao.proposalPolicy,
    SETTINGS_TOKEN_NAME,
    newTerms,
  ]);
  const effectHash = resolveScriptHash(effect.code, effect.version);
  // A withdraw-0 script only runs once its reward account exists. The effect is
  // built here, so nothing registered it at deployment.
  await registerScriptCredential(p.provider, p.registrar, effectHash);

  const poll = await runPollRound({
    provider: p.provider,
    dao: p.dao,
    proposer: p.proposer,
    voter: p.voter,
    // Option 0 is the executable winner; option 1 is the commitment the poll is
    // about (the venue's order script, or the new cap's bound script).
    results: [effectHash, p.subject],
    label: p.label,
    accepted: p.accepted,
    ...(p.createWindowMs === undefined ? {} : { createWindowMs: p.createWindowMs }),
  });
  await p.accepted(
    `close the poll (winner = the bounds effect ${effectHash.slice(0, 12)}...) ` +
      `and Propose a ${p.terms.rateBps} -> ${p.nextRateBps} bps fee rate`,
    p.closer,
    // Re-derived per attempt, the `Propose`'s own finite window included.
    (nowMs) =>
      poll.closure(effect, (from) => [
        proposeParts({
          script: p.settings.script,
          settingsUtxo: p.settings.utxo,
          datum: {
            current: toMeshData(p.settingsDatum.current),
            next: null,
            nextApply: null,
          },
          newValue: newTerms,
          validFrom: from,
          // The instance pins `propose_auth = the deploying key`, so the signature
          // this transaction already carries is what authorises it.
          proposeAuth: { kind: "key", hash: p.terms.beneficiary },
          applyDelay: p.settings.applyDelayMs,
          // The library's default window (30 s) is a block and a half on a public
          // network - a rebuild cannot help a transaction whose own range expired.
          ttlMs: p.ttlMs,
        }),
        ], nowMs),
  );
  return effectHash;
}
