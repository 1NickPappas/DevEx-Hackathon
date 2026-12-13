/**
 * Where the write path's MeshJS provider should point, and the Blockfrost-
 * compatible base URL a bare `fetch` reaches — both from the same URL and key
 * the read path (`chain.ts`) uses.
 *
 * `BlockfrostProvider` picks its mode from its first argument — a base URL, or a
 * project id from which it derives `https://cardano-<network>…` — and its URL
 * mode sends no `project_id` header. So "the URL and the key" are not one
 * constructor call, and which call it is depends on the host. The flows also
 * need `storeUrl`: the routes MeshJS does not expose (a transaction's UTxOs, a
 * script's bytes by hash, an address's transactions) are fetched directly, and
 * on a keyed port the key has to be *in the URL* for a bare `fetch` to carry it.
 *
 * That decision is pure, so it lives here rather than inside `chain-context.ts`
 * and can be unit-tested without MeshJS or a browser.
 */

/** How to build the provider. */
export type ProviderTarget =
  /** A base URL. `projectId`, when set, is the header its URL mode omits. */
  | { kind: "url"; url: string; projectId?: string }
  /** A Blockfrost project id, whose prefix names the network and the host. */
  | { kind: "project-id"; projectId: string };

/** The provider to build, and the base URL a bare `fetch` reaches (trailing slash). */
export type ProviderPlan = { provider: ProviderTarget; storeUrl: string };

/** The host of a URL, or "" when it cannot be read as one. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/**
 * The plan for `chainUrl` and `key`:
 *
 *  - no key — a local devnet's Yaci Store, which is Blockfrost-compatible;
 *  - a **Demeter** host — the key rides as the first host label, the form Demeter
 *    documents for MeshJS and the one `off-chain/scripts/lib/devnet.ts` builds,
 *    because MeshJS cannot set the `dmtr-api-key` header;
 *  - a Blockfrost **project id** — its prefix (`preprod`, `preview`, `mainnet`)
 *    names the network, so the provider derives the standard host itself;
 *  - any other keyed host — the URL, with the `project_id` header `chain.ts`
 *    sends set explicitly.
 */
export function providerPlan(chainUrl: string, key: string): ProviderPlan {
  const base = chainUrl.replace(/\/+$/, "");
  const trimmed = key.trim();
  if (trimmed.length === 0) return { provider: { kind: "url", url: base }, storeUrl: `${base}/` };

  const host = hostOf(base);
  if (host.endsWith(".dmtr.host")) {
    const url = `https://${trimmed}.${host}`;
    return { provider: { kind: "url", url }, storeUrl: `${url}/` };
  }
  if (/^(mainnet|preprod|preview)/.test(trimmed)) {
    // Exactly the host `BlockfrostProvider` derives from the project id.
    const network = trimmed.slice(0, 7);
    return {
      provider: { kind: "project-id", projectId: trimmed },
      storeUrl: `https://cardano-${network}.blockfrost.io/api/v0/`,
    };
  }
  return {
    provider: { kind: "url", url: base, projectId: trimmed },
    storeUrl: `${base}/`,
  };
}
