/**
 * The write path's provider plan, pinned on the cases that actually occur: a
 * local devnet (no key), the demo's Demeter port (key in the host), and a
 * standard Blockfrost project id (network in the prefix). Each case also names
 * the base URL the flows `fetch` directly — on a keyed port the key has to be in
 * that URL, because a bare `fetch` carries no header.
 */
import { describe, expect, it } from "vitest";

import { hostOf, providerPlan } from "@/lib/chain-provider-url";

const DEVNET = "http://localhost:8080/api/v1";
const DEMETER = "https://cardano-preprod.blockfrost-m1.dmtr.host";

describe("providerPlan", () => {
  it("uses the bare URL when no key is set (a local devnet)", () => {
    expect(providerPlan(DEVNET, "")).toEqual({
      provider: { kind: "url", url: DEVNET },
      storeUrl: `${DEVNET}/`,
    });
    expect(providerPlan(DEMETER, "   ")).toEqual({
      provider: { kind: "url", url: DEMETER },
      storeUrl: `${DEMETER}/`,
    });
  });

  it("carries a Demeter port's key as the first host label, in both the provider and store URL", () => {
    expect(providerPlan(DEMETER, "dmtr_abc123")).toEqual({
      provider: { kind: "url", url: "https://dmtr_abc123.cardano-preprod.blockfrost-m1.dmtr.host" },
      storeUrl: "https://dmtr_abc123.cardano-preprod.blockfrost-m1.dmtr.host/",
    });
  });

  it("hands a Blockfrost project id to the provider, and derives the same host for the store URL", () => {
    expect(providerPlan("https://cardano-preprod.blockfrost.io/api/v0", "preprodabc")).toEqual({
      provider: { kind: "project-id", projectId: "preprodabc" },
      storeUrl: "https://cardano-preprod.blockfrost.io/api/v0/",
    });
  });

  it("sends the project_id header for any other keyed host", () => {
    expect(providerPlan("https://blockfrost.example.com/api/v0", "my-key")).toEqual({
      provider: { kind: "url", url: "https://blockfrost.example.com/api/v0", projectId: "my-key" },
      storeUrl: "https://blockfrost.example.com/api/v0/",
    });
  });

  it("trims the key it acts on, and never doubles a trailing slash", () => {
    expect(providerPlan(DEVNET, "  preprodxyz  ").provider).toEqual({
      kind: "project-id",
      projectId: "preprodxyz",
    });
    expect(providerPlan(`${DEVNET}/`, "").storeUrl).toBe(`${DEVNET}/`);
  });
});

describe("hostOf", () => {
  it("reads the host, and gives up quietly on something that is not a URL", () => {
    expect(hostOf(DEMETER)).toBe("cardano-preprod.blockfrost-m1.dmtr.host");
    expect(hostOf("not a url")).toBe("");
  });
});
