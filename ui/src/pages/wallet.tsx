import { AlertTriangle, PlugZap, RefreshCw, Terminal, Wallet } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Shell } from "@/components/shell";
import {
  cip30WalletNames,
  INDEXER_URL,
  networkName,
  truncateAddress,
  YACI_ADMIN_URL,
} from "@/lib/devnet";
import type { WalletRead } from "@/lib/mesh-read";
import { useWallet } from "@/lib/wallet-context";

/** Lovelace → ADA, exactly, without a float in the way. */
function ada(lovelace: bigint): string {
  const whole = lovelace / 1_000_000n;
  const frac = (lovelace % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac.length > 0 ? `${grouped}.${frac}` : grouped;
}

/** An asset unit is `policyId` + asset-name hex; show both, decoded when it is text. */
function tokenLabel(unit: string): { name: string; policy: string } {
  const policy = unit.slice(0, 56);
  const nameHex = unit.slice(56);
  let name = nameHex;
  if (nameHex.length > 0 && /^[0-9a-fA-F]+$/.test(nameHex) && nameHex.length % 2 === 0) {
    const bytes = nameHex.match(/../g) ?? [];
    const text = bytes.map((b) => String.fromCharCode(Number.parseInt(b, 16))).join("");
    if (bytes.every((b) => Number.parseInt(b, 16) >= 32 && Number.parseInt(b, 16) < 127)) name = text;
  }
  return { name: name.length > 0 ? name : "(no asset name)", policy };
}

function WalletHeader() {
  const { state } = useWallet();
  return (
    <header className="border-b bg-card">
      <div className="mx-auto flex max-w-[1400px] flex-col gap-4 px-6 py-8">
        <div className="flex flex-wrap items-center gap-2">
          <Wallet className="size-5 text-muted-foreground" />
          <span className="text-sm font-medium">Wallet</span>
          {state.status === "connected" ? (
            <Badge variant="accepted" className="font-normal">
              real — read live from a local test network
            </Badge>
          ) : state.status === "error" ? (
            <Badge variant="refused" className="font-normal">
              read failed
            </Badge>
          ) : (
            <Badge variant="outline" className="font-normal">
              not connected
            </Badge>
          )}
        </div>
        <h1 className="max-w-3xl text-2xl font-semibold tracking-tight">
          The one page that touches a real chain.
        </h1>
        <p className="max-w-3xl text-muted-foreground">
          Everywhere else this site is a mock: the balances, the names and the proposals are
          hand-written examples, and it says so on every page. This page is different. It can derive a
          real address on a local Yaci DevKit devnet, connect to that devnet's indexer, and read the
          address's actual balance off the chain. It reads only — it never signs, sends or moves
          anything — and it says on screen which number came from the chain and which did not.
        </p>
      </div>
    </header>
  );
}

/** What connecting will do, before it is asked to. */
function DisconnectedIntro() {
  const { connect, connectCip30 } = useWallet();
  const [cip30, setCip30] = useState<string[]>([]);

  useEffect(() => {
    setCip30(cip30WalletNames());
  }, []);

  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle className="text-base">Connect</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <dl className="flex flex-col gap-2 text-sm">
          <div className="flex flex-wrap gap-x-2">
            <dt className="text-muted-foreground">What it does:</dt>
            <dd>
              derives the devnet's standard throwaway address and reads its balance through a MeshJS
              <code className="mx-1 rounded bg-muted px-1 py-0.5 text-xs">YaciProvider</code>
              against the local indexer below. Nothing is signed; no key leaves the page.
            </dd>
          </div>
          <div className="flex flex-wrap gap-x-2">
            <dt className="text-muted-foreground">Indexer it will read:</dt>
            <dd className="font-mono text-xs">{INDEXER_URL}</dd>
          </div>
          <div className="flex flex-wrap gap-x-2">
            <dt className="text-muted-foreground">Faucet admin API:</dt>
            <dd className="font-mono text-xs">{YACI_ADMIN_URL}</dd>
          </div>
          <div className="flex flex-wrap gap-x-2">
            <dt className="text-muted-foreground">If the devnet is down:</dt>
            <dd>
              this fails and names the endpoint it tried. It never shows a stand-in number while
              pretending to be connected.
            </dd>
          </div>
        </dl>
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => void connect()}>
            <PlugZap />
            Connect to the local devnet
          </Button>
        </div>
        {cip30.length > 0 ? (
          <div className="flex flex-col gap-2 border-t pt-4">
            <p className="text-sm text-muted-foreground">
              This browser also exposes CIP-30 extension{cip30.length > 1 ? "s" : ""}. Same read-only
              use: enable it, ask for its address and balance. Which chain it is on is the extension's
              answer, not this page's.
            </p>
            <div className="flex flex-wrap gap-2">
              {cip30.map((name) => (
                <Button
                  key={name}
                  variant="outline"
                  size="sm"
                  onClick={() => void connectCip30(name, name)}
                >
                  Use {name}
                </Button>
              ))}
            </div>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function ConnectingCard() {
  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle className="text-base">Reading the devnet…</CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-sm text-muted-foreground">
          Asking <span className="font-mono text-xs">{INDEXER_URL}</span> for the balance. No mock
          number is shown in the meantime.
        </p>
      </CardContent>
    </Card>
  );
}

/** The real read. Distinct frame, and it names itself as the only real thing here. */
function ConnectedCard({ read, readAt }: { read: WalletRead; readAt: Date }) {
  const { disconnect, connect } = useWallet();
  const lovelace = read.balance.find((b) => b.unit === "lovelace");
  const tokens = read.balance.filter((b) => b.unit !== "lovelace");

  return (
    <Card className="gap-5 border-emerald-300 bg-emerald-50/40">
      <CardHeader className="gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="accepted" className="gap-1 font-normal">
              real data — read from the chain, not from the mock
            </Badge>
            <Badge variant="outline" className="font-normal">
              {read.via === "devnet-mnemonic" ? "local test network" : "CIP-30 extension"}
            </Badge>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={() => void connect()}>
              <RefreshCw />
              Re-read
            </Button>
            <Button variant="ghost" size="sm" onClick={disconnect}>
              Disconnect
            </Button>
          </div>
        </div>
        <p className="max-w-3xl text-sm text-emerald-900">
          Everything inside this box was read live from a chain just now. It is not from
          <code className="mx-1 rounded bg-emerald-100 px-1 py-0.5 text-xs">src/mock/treasury.ts</code>
          — those numbers stay on the mock pages, where they are labelled as mock. The two are never
          mixed.
        </p>
      </CardHeader>

      <CardContent className="flex flex-col gap-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">Address read</span>
            <span className="break-all font-mono text-xs">{read.address}</span>
          </div>
          <div className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">Network</span>
            <span className="text-sm">{networkName(read.networkId)}</span>
          </div>
        </div>

        <div className="flex flex-wrap gap-8">
          <div className="flex flex-col">
            <span className="text-xs text-muted-foreground">ADA</span>
            <span className="text-2xl font-semibold tabular-nums">
              {lovelace ? ada(BigInt(lovelace.quantity)) : "0"}
            </span>
            <span className="font-mono text-xs text-muted-foreground">
              {lovelace
                ? `${lovelace.quantity} lovelace`
                : "the indexer confirms: no lovelace UTxO at this address"}
            </span>
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">Native tokens</span>
            {tokens.length === 0 ? (
              <span className="text-sm text-muted-foreground">
                none at this address right now
              </span>
            ) : (
              <ul className="flex flex-col gap-1">
                {tokens.map((t) => {
                  const label = tokenLabel(t.unit);
                  return (
                    <li key={t.unit} className="flex flex-wrap items-baseline gap-x-2">
                      <span className="text-sm font-medium tabular-nums">{t.quantity}</span>
                      <span className="text-sm">{label.name}</span>
                      <span className="font-mono text-xs text-muted-foreground">
                        policy {label.policy}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>

        <div className="flex flex-col gap-2 rounded-lg border border-emerald-200 bg-background/70 p-4">
          <h3 className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
            <Terminal className="size-3.5" />
            Where this number came from
          </h3>
          <p className="text-sm">{read.source}</p>
          <dl className="flex flex-col gap-1 text-xs">
            <div className="flex flex-wrap gap-x-2">
              <dt className="text-muted-foreground">Endpoint:</dt>
              <dd className="font-mono break-all">{read.endpoint}</dd>
            </div>
            <div className="flex flex-wrap gap-x-2">
              <dt className="text-muted-foreground">Read at:</dt>
              <dd>{readAt.toLocaleString()}</dd>
            </div>
            <div className="flex flex-wrap gap-x-2">
              <dt className="text-muted-foreground">Signed / sent:</dt>
              <dd>nothing — this page only asked for an address and a balance</dd>
            </div>
          </dl>
          <p className="text-xs text-muted-foreground">
            {read.via === "devnet-mnemonic"
              ? "A local throwaway devnet, funded by its own faucet. Test funds only: this address and this balance do not exist on mainnet."
              : "The balance is whatever the extension reports; this page did not choose the network."}
          </p>
        </div>
      </CardContent>
    </Card>
  );
}

/** The failure state. It names the endpoint and shows no number at all. */
function ErrorCard({ message, endpoint }: { message: string; endpoint: string }) {
  const { connect, disconnect } = useWallet();
  return (
    <Card className="gap-4 border-rose-300 bg-rose-50/50">
      <CardHeader className="gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="refused" className="gap-1 font-normal">
            <AlertTriangle className="size-3" />
            could not read a balance
          </Badge>
        </div>
        <CardTitle className="text-base">
          The devnet could not be reached, so there is no balance to show.
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm">{message}</p>
        <dl className="flex flex-col gap-1 text-xs">
          <div className="flex flex-wrap gap-x-2">
            <dt className="text-muted-foreground">Endpoint tried:</dt>
            <dd className="font-mono break-all">{endpoint}</dd>
          </div>
        </dl>
        <p className="text-sm text-rose-900">
          No number is rendered on purpose: a fabricated or stale balance would be worse than an
          error, so this page shows the failure and names the endpoint instead.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => void connect()}>
            <RefreshCw />
            Try again
          </Button>
          <Button variant="ghost" size="sm" onClick={disconnect}>
            Dismiss
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

export function WalletPage() {
  const { state } = useWallet();

  return (
    <Shell header={<WalletHeader />}>
      <div className="flex max-w-4xl flex-col gap-6">
        {state.status === "disconnected" ? <DisconnectedIntro /> : null}
        {state.status === "connecting" ? <ConnectingCard /> : null}
        {state.status === "connected" ? (
          <ConnectedCard read={state.read} readAt={state.readAt} />
        ) : null}
        {state.status === "error" ? (
          <ErrorCard message={state.message} endpoint={state.endpoint} />
        ) : null}

        <Card className="gap-3 bg-muted/30">
          <CardContent className="flex flex-col gap-2 pt-6">
            <h2 className="text-sm font-medium">Where the rest of the site stands</h2>
            <p className="text-sm text-muted-foreground">
              The treasury balances, proposals and rules on the other pages are hand-written examples
              with no wallet and no chain behind them — this change did not touch them.
              {state.status === "connected"
                ? " Only the balance, address and network above came from a chain."
                : " Right now nothing on this site is connected to anything."}{" "}
              <Link to="/docs/is-this-real" className="font-medium text-foreground underline underline-offset-4">
                Is this real?
              </Link>{" "}
              says which is which, page by page.
            </p>
            {state.status === "connected" ? (
              <p className="text-sm text-muted-foreground">
                The address above is abbreviated in the top bar as{" "}
                <span className="font-mono text-xs">{truncateAddress(state.read.address)}</span>.
                That label is the connected state; the mock pages never show an address of yours.
              </p>
            ) : null}
          </CardContent>
        </Card>
      </div>
    </Shell>
  );
}
