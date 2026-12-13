import { Wallet } from "lucide-react";
import { NavLink, useLocation } from "react-router-dom";

import { LoudCreateLink, useNeedsCreate } from "@/components/loud-create";
import { preferredCip30Wallet, truncateAddress } from "@/lib/devnet";
import { useCip30Wallets, useWallet } from "@/lib/wallet-context";
import { cn } from "@/lib/utils";

const tabs = [
  { to: "/", label: "DAOs" },
  { to: "/control-room", label: "Control room" },
  { to: "/evidence", label: "Evidence" },
  { to: "/docs", label: "Docs" },
];

/**
 * The wallet control. With a CIP-30 wallet present, `Connect` asks that wallet to
 * open its own popup (`connectCip30`); with none, it links to `/wallet`, which
 * says there is nothing to connect to. Once a real balance has been read it shows
 * the truncated address. It reflects state, it does not invent one — a failed read
 * shows the connection as failed, never as connected.
 */
function WalletControl() {
  const { state, connectCip30 } = useWallet();
  const wallets = useCip30Wallets();
  const base = "flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium";

  if (state.status === "connected") {
    return (
      <NavLink
        to="/wallet"
        title={`Connected — real balance read from ${state.read.endpoint}`}
        className={cn(
          base,
          "border-emerald-200 bg-emerald-50 font-mono text-emerald-800 hover:bg-emerald-100",
        )}
      >
        <span className="size-1.5 rounded-full bg-emerald-500" aria-hidden />
        {truncateAddress(state.read.address)}
      </NavLink>
    );
  }

  if (state.status === "connecting") {
    return (
      <span className={cn(base, "border-border text-muted-foreground")}>
        <Wallet className="size-3.5" aria-hidden />
        Connecting…
      </span>
    );
  }

  if (state.status === "declined") {
    return (
      <NavLink
        to="/wallet"
        title="The wallet declined the connection — open the wallet page to try again"
        className={cn(base, "border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100")}
      >
        <span className="size-1.5 rounded-full bg-amber-500" aria-hidden />
        Connect?
      </NavLink>
    );
  }

  if (state.status === "error") {
    return (
      <NavLink
        to="/wallet"
        title={`Last connection attempt failed (${state.endpoint}) — open the wallet page for the error`}
        className={cn(base, "border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100")}
      >
        <span className="size-1.5 rounded-full bg-amber-500" aria-hidden />
        Connect?
      </NavLink>
    );
  }

  const wallet = preferredCip30Wallet(wallets);
  if (wallet !== undefined) {
    return (
      <button
        type="button"
        onClick={() => void connectCip30(wallet.key, wallet.name)}
        title={`Open the ${wallet.name} wallet popup and connect this site`}
        className={cn(base, "cursor-pointer border-border text-foreground hover:bg-accent")}
      >
        <Wallet className="size-3.5" aria-hidden />
        Connect
      </button>
    );
  }

  return (
    <NavLink
      to="/wallet"
      className={cn(base, "border-border text-foreground hover:bg-accent")}
    >
      <Wallet className="size-3.5" aria-hidden />
      Connect
    </NavLink>
  );
}

export function TopNav() {
  const { pathname } = useLocation();
  const { state } = useWallet();
  const needsCreate = useNeedsCreate();
  const daoArea = pathname === "/" || pathname.startsWith("/dao");

  return (
    <nav className="border-b bg-card">
      <div className="mx-auto flex max-w-[1400px] items-center gap-1 px-6">
        {tabs.map((t) => {
          const active =
            t.to === "/control-room"
              ? pathname.startsWith("/control-room")
              : t.to === "/evidence"
                ? pathname.startsWith("/evidence")
                : t.to === "/docs"
                  ? pathname.startsWith("/docs")
                  : daoArea;
          return (
            <NavLink
              key={t.to}
              to={t.to}
              className={cn(
                "-mb-px border-b-2 px-3 py-3 text-sm font-medium transition-colors",
                active
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {t.label}
            </NavLink>
          );
        })}
        <div className="ml-auto flex items-center gap-2">
          {/* Keeps drawing the eye after the connect modal is dismissed, until a
              DAO exists — the same session store the list marks its rows from. */}
          {state.status === "connected" && needsCreate ? <LoudCreateLink /> : null}
          <WalletControl />
        </div>
      </div>
    </nav>
  );
}
