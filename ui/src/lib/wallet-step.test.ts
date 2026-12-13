/**
 * The step-outcome mapping.
 *
 * The distinction this file pins is the one the walkthrough depends on: a wallet
 * that declines to sign is a *normal* outcome, not an error, and it must not be
 * confused with a chain refusal, an unreachable port, or a treasury the connected
 * wallet did not deploy — four different things the panel says four different
 * ways.
 */
import { describe, expect, it } from "vitest";

import { classifyStepError, messageOf, SignatureDeclinedError } from "@/lib/wallet-step";

describe("classifyStepError", () => {
  it("reads a tagged signature refusal as declined", () => {
    const err = new SignatureDeclinedError(new Error("User rejected the request"));
    const outcome = classifyStepError(err);
    expect(outcome.status).toBe("declined");
    expect(outcome.message).toContain("User rejected the request");
  });

  it("recognises the tag by name, not by identity (HMR can hand back another module)", () => {
    const err = new Error("closed the popup");
    err.name = "SignatureDeclinedError";
    expect(classifyStepError(err).status).toBe("declined");
  });

  it("reads a treasury this wallet did not deploy as its own outcome", () => {
    const err = new Error("only the account that deployed this treasury can drive it");
    err.name = "RecoveryError";
    const outcome = classifyStepError(err);
    expect(outcome.status).toBe("not-deployer");
    expect(outcome.message).toContain("only the account that deployed this treasury");
  });

  it("reads a transport failure as unavailable, not as a refusal", () => {
    expect(classifyStepError(new Error("fetch failed")).status).toBe("unavailable");
    expect(
      classifyStepError(new Error("http://localhost:8080 could not be reached — ECONNREFUSED"))
        .status,
    ).toBe("unavailable");
  });

  it("reads a ledger refusal as refused, verbatim", () => {
    const err = new Error(
      'script evaluation failed: Reward[0] failed: Error evaluated [script 2418cb65…]',
    );
    const outcome = classifyStepError(err);
    expect(outcome.status).toBe("refused");
    expect(outcome.message).toBe(err.message);
  });

  it("treats a non-Error as refused, showing what it was", () => {
    const outcome = classifyStepError("the round did not close");
    expect(outcome.status).toBe("refused");
    expect(outcome.message).toBe("the round did not close");
  });
});

describe("messageOf", () => {
  it("reads a string as itself and an object by its message", () => {
    expect(messageOf("boom")).toBe("boom");
    expect(messageOf(new Error("boom"))).toBe("boom");
    expect(messageOf({ message: "boom" })).toBe("boom");
  });
});
