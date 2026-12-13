/**
 * The whole application, end to end, on one network - the full-flow test.
 *
 * It walks the repo's own flow runners in order, exactly as a client would:
 *
 *   1. **DAO creation** - `runAssemble` deploys a fresh DAO (its settings
 *      instance, the smart-wallet treasury and the registry) and proves the
 *      treasury's bounds with real transactions.
 *   2. **A governance proposal** - `runGovern` runs propose -> vote -> tally ->
 *      close -> timelock -> apply, and reads the applied value back off chain.
 *   3. **The venue deployment** - `runVenue` stands up the DeFi venue the
 *      treasury will supply liquidity to, and a treasury whose allow-list names
 *      that venue's order script (the DAO creation of the venue leg).
 *   4. **Funding the treasury** - `runVenueFunding` mints the fixture's asset
 *      and deposits it into the treasury wallet through the wallet's own
 *      `Deposit` path, the only way value may enter it.
 *   5. **The venue order** - `runVenueOrder` has the treasury submit a liquidity
 *      order to the venue's order script.
 *
 * It then STOPS. The venue's scoop - a permissionless scooper processing that
 * order against the pool - is proven separately by
 * `just -f off-chain/Justfile venue-scoop` and is deliberately not part of this
 * test.
 *
 * Each runner records its checks instead of throwing, so this test asserts on
 * every one of them, grouped by step, and every transaction the run submits is
 * captured (see `./flow-report.ts`). The run writes `off-chain/.e2e/report.md`
 * and `report.json`: the network, the date, each step in order and every
 * transaction hash it produced - the artefact a future preprod run is read for.
 *
 * The network is a parameter, not a constant: it comes from the repo's shared
 * `../.env` through `scripts/lib/devnet.ts` (blank `INDEXER_URL` = preprod
 * through Demeter, a URL = a local devnet, unset = the local default), so the
 * same test points at preprod by editing that file, not this one.
 */
import { existsSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { devnetReachable, INDEXER_URL } from "../helpers/devnet.js";
import {
  counts,
  type Report
} from "../../src/flows/checks.js";
import { runAssemble } from "../../scripts/treasury/assemble.js";
import { runGovern } from "../../scripts/treasury/govern.js";
import { runVenueFunding } from "../../scripts/venue/funding.js";
import { runVenueOrder } from "../../scripts/venue/order.js";
import { runVenue } from "../../scripts/venue/sundae.js";
import {
  explorerBase,
  networkEndpoint,
  networkName,
  recordSubmissions,
  writeFlowReport,
  type FlowReport,
  type FlowStep,
} from "./flow-report.js";

/**
 * A local devnet is configured by giving its URL to `INDEXER_URL`; blank names
 * preprod instead, so an unreachable *configured* devnet is a skip while a
 * preprod run is not - it proceeds against that network.
 */
const devnetConfigured = INDEXER_URL !== "";
const reachable = devnetConfigured ? await devnetReachable() : true;

/** One step of the full flow: a description, a runner, and its report id. */
const stepDefs: {
  name: string;
  runner: string;
  run: () => Promise<Report>;
}[] = [
  {
    name: "DAO creation and the treasury's bounds",
    runner: "runAssemble",
    run: runAssemble,
  },
  {
    name: "A governance proposal that passes",
    runner: "runGovern",
    run: runGovern,
  },
  {
    name: "The venue deployment (the treasury the order needs)",
    runner: "runVenue",
    run: runVenue,
  },
  {
    name: "Funding the treasury through its own deposit path",
    runner: "runVenueFunding",
    run: runVenueFunding,
  },
  {
    name: "The treasury supplies liquidity (the venue order)",
    runner: "runVenueOrder",
    run: runVenueOrder,
  },
];

// Run the whole flow once, at module scope, so every step's report is available
// to the tests below. The steps are sequential by construction - each deploys
// what the next reads off the chain.
const startedAt = new Date().toISOString();
const steps: FlowStep[] = [];

if (reachable) {
  let active: FlowStep | undefined;
  recordSubmissions((hash) => {
    const step = active;
    if (step !== undefined && !step.transactions.includes(hash)) {
      step.transactions.push(hash);
    }
  });

  for (const def of stepDefs) {
    const step: FlowStep = {
      name: def.name,
      runner: def.runner,
      flow: "",
      passed: 0,
      failed: 0,
      transactions: [],
    };
    active = step;
    try {
      const report = await def.run();
      const { passed, failed } = counts(report);
      step.flow = report.flow;
      step.passed = passed;
      step.failed = failed;
      if (report.error !== undefined) step.error = report.error;
    } catch (err) {
      step.error = err instanceof Error ? (err.stack ?? err.message) : String(err);
    } finally {
      active = undefined;
    }
    steps.push(step);
    console.log(
      `\n[full-flow] ${step.name}: ${step.passed} passed, ${step.failed} failed, ` +
        `${step.transactions.length} transaction(s)`,
    );
  }
}

const finishedAt = new Date().toISOString();
const explorer = explorerBase();
const flowReport: FlowReport = {
  network: networkName(),
  onDevnet: explorer === undefined,
  endpoint: networkEndpoint(),
  ...(explorer === undefined ? {} : { explorer }),
  startedAt,
  finishedAt,
  steps,
};
const reportPaths = reachable ? writeFlowReport(flowReport) : undefined;
if (reportPaths !== undefined) {
  console.log(`\n[full-flow] report written to ${reportPaths.md} and ${reportPaths.json}`);
}

describe.skipIf(!reachable)(`full flow on ${networkName()}`, () => {
  for (const step of steps) {
    it(`${step.name} (${step.runner})`, () => {
      expect(step.error, step.error).toBeUndefined();
      expect(step.failed, `${step.failed} of the step's checks failed`).toBe(0);
      expect(
        step.transactions.length,
        "the step submitted no transaction",
      ).toBeGreaterThan(0);
    });
  }

  it("the report names every transaction the run produced", () => {
    expect(reportPaths, "no report was written").toBeDefined();
    const { md, json } = reportPaths!;
    expect(existsSync(md)).toBe(true);
    expect(existsSync(json)).toBe(true);

    const parsed = JSON.parse(readFileSync(json, "utf8")) as FlowReport;
    expect(parsed.network).toBe(networkName());
    expect(parsed.endpoint).toBe(networkEndpoint());

    const produced = steps.flatMap((step) => step.transactions);
    const recorded = parsed.steps.flatMap((step) => step.transactions);
    expect(recorded).toEqual(produced);
    expect(produced.length).toBeGreaterThan(0);

    const text = readFileSync(md, "utf8");
    for (const hash of produced) expect(text).toContain(hash);
  });
});
