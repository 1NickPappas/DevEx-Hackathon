/**
 * The wallet connection's state, shared by the `/wallet` page and the control in
 * `TopNav`. It holds only what the screen has to state: which read happened, from
 * where, when — or why it could not happen. No fallback, no mock number.
 *
 * The MeshJS module is imported lazily here (and only here), so it lands in its own
 * chunk: the mock pages never fetch it. See `src/lib/mesh-read.ts`.
 */
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { INDEXER_URL } from "@/lib/devnet";
import type { WalletRead } from "@/lib/mesh-read";

export type WalletState =
  | { status: "disconnected" }
  | { status: "connecting" }
  | { status: "connected"; read: WalletRead; readAt: Date }
  | { status: "error"; message: string; endpoint: string };

type WalletContextValue = {
  state: WalletState;
  connect: () => Promise<void>;
  connectCip30: (walletName: string, displayName: string) => Promise<void>;
  disconnect: () => void;
};

const WalletContext = createContext<WalletContextValue | null>(null);

export function WalletProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<WalletState>({ status: "disconnected" });

  const run = useCallback(
    async (read: () => Promise<WalletRead>, endpoint: string) => {
      setState({ status: "connecting" });
      try {
        const result = await read();
        setState({ status: "connected", read: result, readAt: new Date() });
      } catch (err) {
        setState({
          status: "error",
          message: err instanceof Error ? err.message : String(err),
          endpoint,
        });
      }
    },
    [],
  );

  const connect = useCallback(async () => {
    // The one deferred import in the app: see src/lib/mesh-read.ts for why.
    const mesh = await import("@/lib/mesh-read");
    await run(mesh.connectToDevnet, INDEXER_URL);
  }, [run]);

  const connectCip30 = useCallback(
    async (walletName: string, displayName: string) => {
      const mesh = await import("@/lib/mesh-read");
      await run(() => mesh.connectWithCip30(walletName, displayName), `window.cardano.${walletName}`);
    },
    [run],
  );

  const disconnect = useCallback(() => setState({ status: "disconnected" }), []);

  const value = useMemo(
    () => ({ state, connect, connectCip30, disconnect }),
    [state, connect, connectCip30, disconnect],
  );

  return <WalletContext.Provider value={value}>{children}</WalletContext.Provider>;
}

export function useWallet(): WalletContextValue {
  const value = useContext(WalletContext);
  if (value === null) throw new Error("useWallet must be used inside a <WalletProvider>");
  return value;
}
