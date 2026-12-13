/**
 * The directory: every DAO the app can show, from the two sources it has.
 *
 * - the **chain** — one request to the directory policy's address, then a read
 *   per DAO (see `dao-read.ts`). This is what a judge opening the deployed URL
 *   sees; it needs no service of ours, which is the whole point.
 * - the **deployment service** (`VITE_DEPLOY_URL`) — the local *write* seam. A
 *   treasury created from this browser is real and is rendered from that
 *   service's own response. It is not part of the deployed site.
 *
 * The two are read in parallel and kept apart: a chain that is unreachable does
 * not hide a treasury created here, and a service that is down does not hide the
 * chain. When the chain cannot be read the pages say so and fall back to the
 * labelled mock — never to an invented row.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import {
  DEPLOY_CONFIGURED,
  failureMessage,
  listDaos,
  type CreatedDao,
} from "@/lib/deploy-service";
import type { ChainDao } from "@/lib/dao-read";

/**
 * The deployment service's answer. `not-configured` is the published site's
 * normal state: `VITE_DEPLOY_URL` was never set, so no request is made at all
 * and the service-backed controls are hidden rather than pointed at the
 * visitor's own machine.
 */
export type DirectoryState =
  | { status: "loading" }
  | { status: "not-configured" }
  | { status: "ready"; daos: CreatedDao[] }
  | { status: "unreachable"; message: string };

/** The chain's answer. `skipped` counts entries whose datum would not decode. */
export type ChainState =
  | { status: "loading" }
  | { status: "ready"; daos: ChainDao[]; skipped: number }
  | { status: "unreachable"; message: string };

type DirectoryValue = {
  /** The deployment service — the local write seam. */
  state: DirectoryState;
  /** The chain — where the deployed pages read from. */
  chain: ChainState;
  /** Re-read the directory from the service. */
  refresh: () => Promise<void>;
  /** Re-read the directory from the chain; `fresh` skips the read cache. */
  refreshChain: (fresh?: boolean) => Promise<void>;
};

const DirectoryContext = createContext<DirectoryValue | null>(null);

export function DaoDirectoryProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<DirectoryState>({ status: "loading" });
  const [chain, setChain] = useState<ChainState>({ status: "loading" });

  const refresh = useCallback(async () => {
    if (!DEPLOY_CONFIGURED) {
      setState({ status: "not-configured" });
      return;
    }
    const result = await listDaos();
    if (result.ok) setState({ status: "ready", daos: result.daos });
    else setState({ status: "unreachable", message: failureMessage(result.failure) });
  }, []);

  const refreshChain = useCallback(async (fresh = false) => {
    setChain({ status: "loading" });
    try {
      // The reader pulls MeshJS in (datum decoding). Loading it on demand keeps
      // it out of the first chunk, so the mock pages never download it - the
      // same reason `mesh-read.ts` is loaded this way.
      const { readDirectory } = await import("@/lib/dao-read");
      const read = await readDirectory(fresh);
      setChain({ status: "ready", daos: read.daos, skipped: read.skipped });
    } catch (err) {
      setChain({
        status: "unreachable",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }, []);

  useEffect(() => {
    void refresh();
    void refreshChain();
  }, [refresh, refreshChain]);

  const value = useMemo(
    () => ({ state, chain, refresh, refreshChain }),
    [state, chain, refresh, refreshChain],
  );

  return <DirectoryContext.Provider value={value}>{children}</DirectoryContext.Provider>;
}

export function useDaoDirectory(): DirectoryValue {
  const value = useContext(DirectoryContext);
  if (value === null) throw new Error("useDaoDirectory must be used inside a <DaoDirectoryProvider>");
  return value;
}
