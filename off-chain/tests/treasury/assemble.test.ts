import { describe, expect, it } from "vitest";

import { devnetReachable } from "../helpers/devnet.js";
import { runAssemble } from "../../scripts/treasury/assemble.js";

// Module scope so the report is available to `it.each`; the flow records
// instead of throwing, so one bad check does not hide the others.
const reachable = await devnetReachable();
const report = reachable ? await runAssemble() : undefined;

describe.skipIf(!reachable)("treasury: assemble", () => {
  it("the flow completed without a setup error", () => {
    expect(report?.error, report?.error).toBeUndefined();
  });

  it.each((report?.checks ?? []).map((check) => [check.title, check] as const))(
    "%s",
    (_title, check) => {
      expect(check.ok, check.detail).toBe(true);
    },
  );
});
