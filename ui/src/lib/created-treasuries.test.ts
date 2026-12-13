/**
 * The session store of created treasuries.
 *
 * The panel's gate depends on it being *narrow* — only the address a wallet
 * actually deployed counts — and on it never throwing into a page render, because
 * storage is unavailable in plenty of ordinary situations (a blocked origin, a
 * private mode) and a treasury it cannot read must read as "not mine", not as a
 * crash.
 */
import { describe, expect, it, vi } from "vitest";

import { deployedHere, rememberTreasury } from "@/lib/created-treasuries";

const KEY = "devex-hackathon.created-treasuries";
const MINE = { address: "addr_test1mine", walletKey: "lace", txIds: ["aa11"] };

function fakeStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe("created-treasuries", () => {
  it("remembers a treasury for the wallet that deployed it, and only that one", () => {
    vi.stubGlobal("window", { sessionStorage: fakeStorage() });
    rememberTreasury(MINE);
    expect(deployedHere(MINE.address, "lace")).toBe(true);
    expect(deployedHere(MINE.address, "eternl")).toBe(false);
    expect(deployedHere("addr_test1someoneelse", "lace")).toBe(false);
    vi.unstubAllGlobals();
  });

  it("ignores entries it cannot make sense of rather than throwing", () => {
    vi.stubGlobal("window", {
      sessionStorage: fakeStorage({ [KEY]: '[{"address":7},{"nope":true}]' }),
    });
    expect(deployedHere("addr_test1mine", "lace")).toBe(false);
    expect(() => rememberTreasury(MINE)).not.toThrow();
    expect(deployedHere(MINE.address, "lace")).toBe(true);
    vi.unstubAllGlobals();
  });

  it("reads as empty, and writes nothing, when there is no storage at all", () => {
    vi.stubGlobal("window", {});
    expect(deployedHere(MINE.address, "lace")).toBe(false);
    expect(() => rememberTreasury(MINE)).not.toThrow();
    vi.unstubAllGlobals();
  });
});
