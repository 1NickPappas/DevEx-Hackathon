/**
 * The wallet connection's state, shared by the `/wallet` page and the control in
 * `TopNav`. It holds only what the screen has to state: which read happened, from
 * where, when — or why it could not happen. No fallback, no mock number.
 *
 * Two sources, never mixed: the browser wallet over CIP-30 (primary — `enable()`
 * opens the extension's popup and the wallet itself answers for its address,
 * network and balance) and the local devnet's throwaway key (secondary). A wallet
 * that declines is a normal answer, so it gets its own state rather than the error
 * state.
 *
 * The MeshJS module is imported lazily here (and only here), so it lands in its own
 * chunk: the mock pages never fetch it. See `src/lib/mesh-read.ts`.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { cip30Wallets, INDEXER_URL, type Cip30Wallet } from "@/lib/devnet";
import type { WalletRead } from "@/lib/mesh-read";

export type WalletState =
  | { status: "disconnected" }
  | { status: "connecting"; label: string }
  | { status: "connected"; read: WalletRead; readAt: Date }
  | { status: "declined"; displayName: string; reason: string }
  | { status: "error"; message: string; endpoint: string };

type WalletContextValue = {
  state: WalletState;
  /** The local devnet path: derive the throwaway address, read it through the indexer. */
  connect: () => Promise<void>;
  /** The CIP-30 path: `enable()` opens the extension's popup, then read from the wallet. */
  connectCip30: (walletKey: string, displayName: string) => Promise<void>;
  /** Repeat whichever connection was attempted last. */
  reconnect: () => Promise<void>;
  disconnect: () => void;
};

const WalletContext = createContext<WalletContextValue | null>(null);

type Attempt = { kind: "devnet" } | { kind: "cip30"; walletKey: string; displayName: string };

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function WalletProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<WalletState>({ status: "disconnected" });
  const last = useRef<Attempt | null>(null);

  const connect = useCallback(async () => {
    last.current = { kind: "devnet" };
    setState({ status: "connecting", label: `the devnet indexer at ${INDEXER_URL}` });
    try {
      // The one deferred import in the app: see src/lib/mesh-read.ts for why.
      const mesh = await import("@/lib/mesh-read");
      const read = await mesh.connectToDevnet();
      setState({ status: "connected", read, readAt: new Date() });
    } catch (err) {
      setState({ status: "error", message: messageOf(err), endpoint: INDEXER_URL });
    }
  }, []);

  const connectCip30 = useCallback(async (walletKey: string, displayName: string) => {
    last.current = { kind: "cip30", walletKey, displayName };
    setState({ status: "connecting", label: `${displayName} (window.cardano.${walletKey})` });
    try {
      const mesh = await import("@/lib/mesh-read");
      const read = await mesh.connectWithCip30(walletKey, displayName);
      setState({ status: "connected", read, readAt: new Date() });
    } catch (err) {
      // Recognised by name, not `instanceof`: HMR can hand back a different module instance.
      if (err instanceof Error && err.name === "Cip30DeclinedError") {
        setState({ status: "declined", displayName, reason: messageOf(err) });
      } else {
        setState({
          status: "error",
          message: messageOf(err),
          endpoint: `window.cardano.${walletKey}`,
        });
      }
    }
  }, []);

  const reconnect = useCallback(async () => {
    const attempt = last.current;
    if (attempt === null) return;
    if (attempt.kind === "devnet") await connect();
    else await connectCip30(attempt.walletKey, attempt.displayName);
  }, [connect, connectCip30]);

  const disconnect = useCallback(() => {
    last.current = null;
    setState({ status: "disconnected" });
  }, []);

  const value = useMemo(
    () => ({ state, connect, connectCip30, reconnect, disconnect }),
    [state, connect, connectCip30, reconnect, disconnect],
  );

  return <WalletContext.Provider value={value}>{children}</WalletContext.Provider>;
}

export function useWallet(): WalletContextValue {
  const value = useContext(WalletContext);
  if (value === null) throw new Error("useWallet must be used inside a <WalletProvider>");
  return value;
}

/**
 * The CIP-30 wallets the browser exposes, re-checked briefly: an extension can
 * inject `window.cardano` a moment after the page renders, so the first empty scan
 * is not the last word. Polling stops as soon as one is found, or after ten
 * seconds — no wallet is not a thing to keep asking about.
 */
export function useCip30Wallets(): Cip30Wallet[] {
  const [wallets, setWallets] = useState<Cip30Wallet[]>(() => cip30Wallets());

  useEffect(() => {
    if (wallets.length > 0) return;
    let attempts = 0;
    const timer = window.setInterval(() => {
      attempts += 1;
      const found = cip30Wallets();
      if (found.length > 0 || attempts >= 20) {
        window.clearInterval(timer);
        if (found.length > 0) setWallets(found);
      }
    }, 500);
    return () => window.clearInterval(timer);
  }, [wallets.length]);

  return wallets;
}
