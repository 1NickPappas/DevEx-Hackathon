import { AlertTriangle, PlugZap, RefreshCw, Terminal, Wallet } from "lucide-react";
import { Link } from "react-router-dom";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Shell } from "@/components/shell";
import {
  CIP30_INSTALL_URL,
  INDEXER_URL,
  networkName,
  truncateAddress,
  walletNetworkName,
  YACI_ADMIN_URL,
} from "@/lib/devnet";
import type { WalletRead } from "@/lib/mesh-read";
import { useCip30Wallets, useWallet } from "@/lib/wallet-context";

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
              {state.read.via === "cip30"
                ? "real — read live from your wallet"
                : "real — read live from a local test network"}
            </Badge>
          ) : state.status === "error" ? (
            <Badge variant="refused" className="font-normal">
              read failed
            </Badge>
          ) : state.status === "declined" ? (
            <Badge variant="pending" className="font-normal">
              not connected — the wallet declined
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
          hand-written examples, and it says so on every page. This page is different. It can connect
          to your own browser wallet over CIP-30 and read that wallet's real address and balance
          straight from the wallet — or, if you would rather not use a real wallet, derive a throwaway
          address on a local Yaci DevKit devnet and read that instead. It reads only — it never signs,
          sends or moves anything — and it says on screen which number came from where.
        </p>
      </div>
    </header>
  );
}

/** What connecting will do, before it is asked to. */
function DisconnectedIntro() {
  const { connect, connectCip30 } = useWallet();
  const wallets = useCip30Wallets();

  return (
    <div className="flex flex-col gap-6">
      <Card className="gap-4 border-emerald-300 bg-emerald-50/40">
        <CardHeader className="gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-base">Connect your browser wallet</CardTitle>
            <Badge variant="accepted" className="font-normal">
              CIP-30 — the real wallet
            </Badge>
          </div>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {wallets.length > 0 ? (
            <>
              <p className="text-sm text-muted-foreground">
                {wallets.length > 1 ? "This browser exposes these CIP-30 wallets" : "This browser exposes a CIP-30 wallet"}.
                Clicking connect asks the wallet to open its own popup and approve this site — the
                extension is what decides, and it is what decides which chain it is on. This page only
                ever reads: it asks the wallet for an address, its network and a balance, and it never
                signs, sends or moves anything.
              </p>
              <div className="flex flex-wrap gap-2">
                {wallets.map((wallet) => (
                  <Button key={wallet.key} onClick={() => void connectCip30(wallet.key, wallet.name)}>
                    <PlugZap />
                    Connect {wallet.name}
                  </Button>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">
                The address and balance come from the wallet itself. No indexer and no provider are
                involved on this path.
              </p>
            </>
          ) : (
            <>
              <p className="text-sm">
                No CIP-30 wallet was detected in this browser, so there is nothing to connect to — and
                this page will not pretend there is.
              </p>
              <p className="text-sm text-muted-foreground">
                Install a browser wallet that speaks CIP-30 — Lace is the one this page is built
                around — then reload this page and the connect button appears here.{" "}
                <a
                  className="font-medium text-foreground underline underline-offset-4"
                  href={CIP30_INSTALL_URL}
                  target="_blank"
                  rel="noreferrer"
                >
                  Get Lace
                </a>
              </p>
            </>
          )}
        </CardContent>
      </Card>

      <Card className="gap-4">
        <CardHeader className="gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-base">Connect to the local devnet</CardTitle>
            <Badge variant="outline" className="font-normal">
              local test network
            </Badge>
          </div>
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
            <Button variant="outline" onClick={() => void connect()}>
              <PlugZap />
              Connect to the local devnet
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

function ConnectingCard({ label }: { label: string }) {
  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle className="text-base">Connecting…</CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-sm text-muted-foreground">
          Waiting on <span className="font-mono text-xs">{label}</span>. No number is shown in the
          meantime.
        </p>
      </CardContent>
    </Card>
  );
}

/** The real read. Distinct frame, and it names itself as the only real thing here. */
function ConnectedCard({ read, readAt }: { read: WalletRead; readAt: Date }) {
  const { disconnect, reconnect } = useWallet();
  const lovelace = read.balance.find((b) => b.unit === "lovelace");
  const tokens = read.balance.filter((b) => b.unit !== "lovelace");
  const viaWallet = read.via === "cip30";

  return (
    <Card className="gap-5 border-emerald-300 bg-emerald-50/40">
      <CardHeader className="gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="accepted" className="gap-1 font-normal">
              real data — read from the chain, not from the mock
            </Badge>
            <Badge variant="outline" className="font-normal">
              {viaWallet ? "your browser wallet (CIP-30)" : "local test network"}
            </Badge>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={() => void reconnect()}>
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
            <span className="text-sm">
              {viaWallet ? walletNetworkName(read.networkId) : networkName(read.networkId)}
            </span>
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
                : viaWallet
                  ? "the wallet reports no lovelace at this address"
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
            {viaWallet
              ? "Read from the wallet itself, not from the local devnet indexer. The wallet reports only its own network id, and preprod and preview both answer 0 — the same id the local devnet uses — so a wallet on preprod is never labelled as the devnet. This figure is whatever this wallet holds."
              : "A local throwaway devnet, funded by its own faucet. Test funds only: this address and this balance do not exist on mainnet."}
          </p>
        </div>
      </CardContent>
    </Card>
  );
}

/**
 * The wallet declined: its popup was closed, or the extension refused. A normal
 * answer, so it is framed as "not connected" — never an error page — and it shows
 * no number at all.
 */
function DeclinedCard({ displayName, reason }: { displayName: string; reason: string }) {
  const { reconnect, disconnect } = useWallet();
  return (
    <Card className="gap-4 border-amber-300 bg-amber-50/50">
      <CardHeader className="gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="pending" className="gap-1 font-normal">
            <AlertTriangle className="size-3" />
            not connected — the wallet declined
          </Badge>
        </div>
        <CardTitle className="text-base">{displayName} did not connect.</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm">
          The wallet's own popup was closed, or the extension refused the request, so this site is
          not connected. That is a normal answer, not a failure — nothing is broken, and no balance is
          shown.
        </p>
        <p className="text-sm text-amber-900">{reason}</p>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => void reconnect()}>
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

/** The failure state. It names the endpoint and shows no number at all. */
function ErrorCard({ message, endpoint }: { message: string; endpoint: string }) {
  const { reconnect, disconnect } = useWallet();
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
          The read failed, so there is no balance to show.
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
          <Button variant="outline" size="sm" onClick={() => void reconnect()}>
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
        {state.status === "connecting" ? <ConnectingCard label={state.label} /> : null}
        {state.status === "connected" ? (
          <ConnectedCard read={state.read} readAt={state.readAt} />
        ) : null}
        {state.status === "declined" ? (
          <DeclinedCard displayName={state.displayName} reason={state.reason} />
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
