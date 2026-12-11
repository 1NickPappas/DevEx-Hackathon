/**
 * The deployment directory: what the deployment service has created, as opposed
 * to what this repository ships as a mock.
 *
 * One fetch on mount, one state for the whole app — the landing list and the
 * `/dao/:id` page both read it, so a treasury created here is one entry
 * everywhere and a deep link to it resolves. When the service is unreachable the
 * state says so: the mock directory still renders, and no invented row appears.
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

import { failureMessage, listDaos, type CreatedDao } from "@/lib/deploy-service";

export type DirectoryState =
  | { status: "loading" }
  | { status: "ready"; daos: CreatedDao[] }
  | { status: "unreachable"; message: string };

type DirectoryValue = {
  state: DirectoryState;
  /** Re-read the directory from the service. */
  refresh: () => Promise<void>;
};

const DirectoryContext = createContext<DirectoryValue | null>(null);

export function DaoDirectoryProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<DirectoryState>({ status: "loading" });

  const refresh = useCallback(async () => {
    const result = await listDaos();
    if (result.ok) setState({ status: "ready", daos: result.daos });
    else setState({ status: "unreachable", message: failureMessage(result.failure) });
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const value = useMemo(() => ({ state, refresh }), [state, refresh]);

  return <DirectoryContext.Provider value={value}>{children}</DirectoryContext.Provider>;
}

export function useDaoDirectory(): DirectoryValue {
  const value = useContext(DirectoryContext);
  if (value === null) throw new Error("useDaoDirectory must be used inside a <DaoDirectoryProvider>");
  return value;
}
