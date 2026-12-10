/**
 * Check collection for the treasury flows.
 *
 * The flows used to print one line per check and throw on the first mismatch.
 * They now RECORD each check instead, so the same run is both a CLI report and
 * a vitest suite: a mismatch is `ok: false` with its evidence, and a refusal
 * that was expected never stops the flow. A setup/flow exception is caught by
 * `runX` and returned as `Report.error`, so the checks that did run survive.
 */

export type Check = { title: string; ok: boolean; detail?: string };

export type Report = { flow: string; checks: Check[]; error?: string };

/** Record checks in order. Recording never throws. */
export class Checks {
  readonly checks: Check[] = [];

  record(title: string, ok: boolean, detail?: string): void {
    this.checks.push(detail === undefined ? { title, ok } : { title, ok, detail });
  }

  pass(title: string, detail?: string): void {
    this.record(title, true, detail);
  }

  fail(title: string, detail?: string): void {
    this.record(title, false, detail);
  }
}

/** A flow exception as report text (stack when available, for diagnosis). */
export function describeError(err: unknown): string {
  const e = err as { stack?: unknown; message?: unknown } | undefined;
  if (typeof e?.stack === "string") return e.stack;
  if (typeof e?.message === "string") return e.message;
  return String(err);
}

/** Passed/failed totals for a report. */
export function counts(report: Report): { passed: number; failed: number } {
  const failed = report.checks.filter((check) => !check.ok).length;
  return { passed: report.checks.length - failed, failed };
}

/**
 * Print a report in the flows' original style: one `v`/`x` line per check with
 * its evidence, then the flow error, if any. The caller prints its own trailing
 * counts, which differ per flow ("held" / "checks passed").
 */
export function printReport(report: Report): void {
  for (const check of report.checks) {
    const mark = check.ok ? "v" : "x";
    const [first = "", ...rest] = check.detail?.split("\n") ?? [];
    console.log(`  ${mark} ${check.title}${first ? ` - ${first}` : ""}`);
    for (const line of rest) console.log(`      ${line}`);
  }
  if (report.error !== undefined) console.error(report.error);
}
