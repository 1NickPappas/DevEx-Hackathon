/**
 * Reporting for the end-to-end flow test.
 *
 * Two jobs, both about the *whole application* rather than one flow:
 *
 *  - **Capture every transaction.** The flows submit from many places (their
 *    own `signAndSubmit`/`landTx`, `scripts/lib/deploy.ts`'s seed spends), but
 *    every signed transaction is handed to a `MeshWallet`, so wrapping
 *    `MeshWallet.prototype.submitTx` records the hash of each successful
 *    submission without touching any flow. The wrapper is installed once and
 *    forwards to whichever collector the test currently wants.
 *
 *  - **Write the report.** The deliverable of a full-flow run is a record a
 *    human or a judge can read: the network, the date, each step in order and
 *    every transaction it produced - with an explorer link whenever the run was
 *    not against the local devnet.
 *
 * The network is the repo's own connection seam, not a constant: importing
 * `scripts/lib/devnet.ts` loads the shared `../.env` (a blank `INDEXER_URL` is
 * preprod through Demeter, a URL is a local devnet, unset is the local default)
 * and exposes the resolved network name and a key-redacted endpoint here.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { MeshWallet, resolveTxHash } from "@meshsdk/core";

import {
  NETWORK_NAME,
  ON_DEVNET,
  STORE_URL_DISPLAY,
} from "../../scripts/lib/devnet.js";

/** One flow runner's turn in the full flow. */
export interface FlowStep {
  /** What this step proves, in the report's own words. */
  name: string;
  /** The runner that performed it (`runAssemble`, `runVenueOrder`, ...). */
  runner: string;
  /** The runner's reported flow id (`assemble`, `venue-order`, ...). */
  flow: string;
  passed: number;
  failed: number;
  /** The runner's setup/flow exception, if it had one. */
  error?: string;
  /** Every transaction hash this step produced, in submission order. */
  transactions: string[];
}

export interface FlowReport {
  network: string;
  onDevnet: boolean;
  /** The endpoint the run talked to (Demeter's port key redacted). */
  endpoint: string;
  /** Explorer base URL, absent on the local devnet (which has none). */
  explorer?: string;
  startedAt: string;
  finishedAt: string;
  steps: FlowStep[];
}

/** Where the report lands: the gitignored `off-chain/.e2e/`. */
const REPORT_DIR = fileURLToPath(new URL("../../.e2e/", import.meta.url));

/** The network this process is configured for, from the shared `../.env`. */
export function networkName(): string {
  return NETWORK_NAME;
}

/** The endpoint this process talks to, with any port key redacted. */
export function networkEndpoint(): string {
  return STORE_URL_DISPLAY;
}

/**
 * An explorer for this network, or `undefined` on the local devnet - which has
 * none, so a devnet run shows bare hashes rather than dead links.
 */
export function explorerBase(): string | undefined {
  return ON_DEVNET ? undefined : `https://${NETWORK_NAME}.cardanoscan.io`;
}

/** Where `writeFlowReport` writes (exposed so the test can assert on it). */
export function reportDir(): string {
  return REPORT_DIR;
}

// ------------------------------------------------ capturing transactions

let collector: ((hash: string) => void) | undefined;
let installed = false;

/**
 * Route every subsequent transaction submission to `onHash`.
 *
 * `MeshWallet.submitTx` is the one seam all of this repo's flows pass through:
 * they build through a provider but always submit a *signed* transaction
 * through a wallet, so this sees the flows' own submits, the deploy library's
 * and any direct `wallet.submitTx` alike. Only a resolved submission is
 * reported - a transaction the chain refused never became a transaction.
 */
export function recordSubmissions(onHash: (hash: string) => void): void {
  if (!installed) {
    const original = MeshWallet.prototype.submitTx;
    MeshWallet.prototype.submitTx = async function (
      this: MeshWallet,
      tx: string,
    ): Promise<string> {
      const hash = await original.call(this, tx);
      collector?.(hash === undefined || hash === "" ? resolveTxHash(tx) : hash);
      return hash;
    };
    installed = true;
  }
  collector = onHash;
}

// ------------------------------------------------------- writing report

/** Write `report.md` and `report.json`; returns both paths. */
export function writeFlowReport(report: FlowReport): { md: string; json: string } {
  mkdirSync(REPORT_DIR, { recursive: true });
  const json = join(REPORT_DIR, "report.json");
  const md = join(REPORT_DIR, "report.md");
  writeFileSync(json, `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(md, renderReport(report));
  return { md, json };
}

/** One transaction line: a bare hash, or a hash linked to an explorer. */
function transactionLine(report: FlowReport, n: number, hash: string): string {
  return report.explorer === undefined
    ? `  ${n}. \`${hash}\``
    : `  ${n}. [\`${hash}\`](${report.explorer}/transaction/${hash})`;
}

export function renderReport(report: FlowReport): string {
  const total = report.steps.reduce((n, step) => n + step.transactions.length, 0);
  const lines = [
    "# End-to-end flow report",
    "",
    `- **Network:** ${report.network}`,
    `- **Endpoint:** ${report.endpoint}`,
    `- **Date:** ${report.startedAt}`,
    `- **Explorer:** ${report.explorer ?? "none (local devnet)"}`,
    `- **Transactions:** ${total} across ${report.steps.length} steps`,
    "",
    "## Steps",
    "",
  ];
  report.steps.forEach((step, i) => {
    lines.push(`### ${i + 1}. ${step.name}`, "");
    lines.push(`- runner: \`${step.runner}\` (flow \`${step.flow}\`)`);
    lines.push(`- checks: ${step.passed} passed, ${step.failed} failed`);
    if (step.error !== undefined) lines.push(`- **error:** ${step.error}`);
    lines.push(`- transactions: ${step.transactions.length}`);
    step.transactions.forEach((hash, j) =>
      lines.push(transactionLine(report, j + 1, hash)),
    );
    lines.push("");
  });
  return `${lines.join("\n")}\n`;
}
