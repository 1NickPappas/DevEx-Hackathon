import { describe, expect, it } from "vitest";

import { devnetReachable } from "../helpers/devnet.js";
import { runRegistry } from "../../scripts/treasury/registry.js";
import type { Check } from "../../scripts/lib/checks.js";

// Module scope so the report is available to `it.each`; the flow records
// instead of throwing, so one bad check does not hide the others.
const reachable = await devnetReachable();
const report = reachable ? await runRegistry() : undefined;

// The report's checks, grouped by the scenario the flow recorded them under,
// in report order: one nested `describe` per scenario, its steps beneath it.
const scenarios = new Map<string, Check[]>();
for (const check of report?.checks ?? []) {
  const group = scenarios.get(check.scenario) ?? [];
  group.push(check);
  scenarios.set(check.scenario, group);
}

describe.skipIf(!reachable)("treasury: registry", () => {
  it("the flow completed without a setup error", () => {
    expect(report?.error, report?.error).toBeUndefined();
  });

  for (const [scenario, checks] of scenarios) {
    describe(scenario, () => {
      it.each(checks.map((check) => [check.title, check] as const))(
        "%s",
        (_title, check) => {
          expect(check.ok, check.detail).toBe(true);
        },
      );
    });
  }
});
