import { Link } from "react-router-dom";
import {
  AlertTriangle,
  ArrowRight,
  CircleCheck,
  Coins,
  ExternalLink,
  Landmark,
  Loader2,
  Scale,
  ShieldCheck,
  Users,
} from "lucide-react";

import { LoudRing } from "@/components/loud-create";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Shell } from "@/components/shell";
import { useCreatedTreasuries } from "@/lib/created-treasuries";
import {
  useDaoDirectory,
  type ChainState,
  type DirectoryState,
} from "@/lib/dao-directory";
import { CHAIN_URL, PREPROD_EXPLORER_ADDRESS } from "@/lib/chain";
import type { ChainDao } from "@/lib/dao-read";
import {
  asList,
  asNumber,
  asText,
  DEPLOY_CONFIGURED,
  DEPLOY_URL,
  type CreatedDao,
} from "@/lib/deploy-service";
import { useWallet } from "@/lib/wallet-context";
import { daos, isActive, type Dao } from "@/mock/daos";
import { fmt } from "@/mock/treasury";
import { cn } from "@/lib/utils";

const principles = [
  {
    icon: Scale,
    title: "The community sets the bounds",
    body: "Token holders govern the recipient allow-list, the per-epoch caps, the asset allow-list and the service-fee terms. Every one of them is enforced on-chain, and none can change instantly — a change queues behind a mandatory apply delay.",
  },
  {
    icon: Users,
    title: "Elected operators move the money",
    body: "An M-of-N committee (or a bot) executes rebalances without a per-action vote and without ever holding custody. Below the signature floor, nothing moves.",
  },
  {
    icon: ShieldCheck,
    title: "Every spend is bounded",
    body: "Value may leave only to an approved credential or back to the treasury, only in an allow-listed asset, and only under the epoch's cap. The bounds are delegated restriction scripts, so no spend can skip one.",
  },
  {
    icon: Coins,
    title: "A governed service fee",
    body: "The operator is paid a share of what the treasury actually moves, capped and payable only to the approved beneficiary — so the community can prove what the operator can take.",
  },
];

function LandingHeader() {
  const { state, chain } = useDaoDirectory();
  const onChain = chain.status === "ready" && chain.daos.length > 0;
  // The local service is a *second* driver, never the published site's. It is
  // either not part of this build (`not-configured`) or, when it is, reachable
  // or not — and none of that gates the wallet-driven create, which needs
  // nothing of ours running.
  const serviceDown = state.status === "unreachable";
  const serviceHere = state.status === "ready" || serviceDown;

  return (
    <header className="border-b bg-card">
      <div className="mx-auto flex max-w-[1400px] flex-col gap-5 px-6 py-10">
        <div className="flex flex-wrap items-center gap-2">
          <Landmark className="size-5 text-muted-foreground" />
          <span className="text-sm font-medium">Bounded treasury</span>
          <Badge variant="outline" className="font-normal">
            {onChain
              ? "read from the chain — every number is a live UTxO, no service behind it"
              : "sample data — the mock is hand-written; a DAO you deploy here is real and labelled"}
          </Badge>
        </div>
        <h1 className="max-w-3xl text-3xl font-semibold tracking-tight">
          A community-owned treasury. The community sets the bounds; elected operators move money
          inside them.
        </h1>
        <p className="max-w-3xl text-muted-foreground">
          The treasury is one on-chain wallet holding ADA and native tokens. Token holders govern the
          bounds — who may be paid, how much per epoch, in which assets, and what the operator may
          charge — and an elected M-of-N committee executes rebalances inside them, with no custody
          and no per-action vote.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <Button asChild>
            <Link to="/dao/new">
              Create a DAO
              <ArrowRight />
            </Link>
          </Button>
          <Button variant="outline" asChild>
            <Link to="/control-room">Open the control room</Link>
          </Button>
        </div>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Creating a DAO is built and signed <span className="font-medium text-foreground">in your
          browser, by your own wallet</span> — nothing of ours has to be running. It is about ten to
          twelve transactions, each confirmed in your wallet, and it parks roughly 450 test ADA in
          reference-script outputs (most of it recoverable). Your wallet pays every fee.{" "}
          {serviceHere
            ? "A local devnet service is also reachable on this machine and can drive the same steps."
            : null}
          {serviceDown
            ? ` The local devnet service at ${DEPLOY_URL} could not be reached — the wallet-driven path does not need it.`
            : null}
        </p>
        <p className="text-sm text-muted-foreground">
          Never touched a blockchain?{" "}
          <Link to="/docs" className="font-medium text-foreground underline underline-offset-4">
            Read the guide
          </Link>{" "}
          — ten short pages, plain words.
        </p>
      </div>
    </header>
  );
}

/**
 * A treasury this site ships: Project X (this repository's real deployment,
 * mocked here) or one of the clearly-labelled illustrative ones.
 */
function MockRow({ dao }: { dao: Dao }) {
  const active = dao.proposals.filter(isActive).length;
  return (
    <Link
      to={`/dao/${dao.id}`}
      className="group flex flex-wrap items-center justify-between gap-4 rounded-lg border bg-card p-4 transition-colors hover:bg-muted/50"
    >
      <div className="flex min-w-[240px] flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-medium group-hover:underline">{dao.name}</h3>
          {dao.kind === "real" ? (
            <Badge variant="secondary" className="font-normal">
              live deployment
            </Badge>
          ) : (
            <Badge variant="outline" className="font-normal">
              illustrative
            </Badge>
          )}
        </div>
        <p className="text-sm text-muted-foreground">{dao.tagline}</p>
      </div>

      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        <div className="flex flex-col">
          <span className="text-xs text-muted-foreground">holds</span>
          <span className="text-sm tabular-nums">
            {fmt(dao.assets[0].amount)} {dao.assets[0].asset}
            {dao.assets.length > 1 ? ` +${dao.assets.length - 1}` : ""}
          </span>
        </div>
        <div className="flex flex-col">
          <span className="text-xs text-muted-foreground">operators</span>
          <span className="text-sm tabular-nums">
            {dao.operators.threshold} of {dao.operators.total}
          </span>
        </div>
        <div className="flex flex-col">
          <span className="text-xs text-muted-foreground">active proposals</span>
          <span className="text-sm tabular-nums">{active}</span>
        </div>
        <ArrowRight className="size-4 text-muted-foreground" />
      </div>
    </Link>
  );
}

/**
 * The explorer's page for a treasury, from the one explorer base every link on
 * this site uses. The card shows the address it links to, so what the link goes
 * to is never in doubt.
 */
function ExplorerLink({ address }: { address: string }) {
  return (
    <a
      href={`${PREPROD_EXPLORER_ADDRESS}${address}`}
      target="_blank"
      rel="noreferrer"
      className="inline-flex shrink-0 items-center gap-1 hover:underline"
    >
      explorer
      <ExternalLink className="size-3" />
    </a>
  );
}

/**
 * A treasury read from the chain. Every number on the row is the chain's own —
 * the directory entry named the wallet, the wallet's UTxOs hold the balance and
 * the config instance holds the operators — and the badge says where it came
 * from. No mock field is borrowed to fill a gap.
 *
 * Three facts about the visitor can mark a row, and each is read from the chain
 * or the session store rather than guessed:
 *
 * - `operator` — the connected wallet's key hash is one of the treasury's
 *   operators, compared against the operator set the config instance carries.
 *   Those rows lead the list and take the accent, because they are the ones the
 *   visitor can actually move money in. It comes from the chain, not from the
 *   count on the card and not from this browser's memory.
 * - `highlight` — this session created it, so it is the row the post-deployment
 *   modal just pointed at; it keeps the "create" accent and pulse.
 * - `newest` — of the created ones, the last.
 *
 * The card is a `div` rather than one big link so the address can carry its own
 * explorer link: an anchor inside an anchor is not a thing.
 */
function ChainRow({
  dao,
  operator,
  highlight,
  newest,
}: {
  dao: ChainDao;
  operator: boolean;
  highlight: boolean;
  newest: boolean;
}) {
  const active = dao.proposals.filter(isActive).length;
  const held = dao.assets[0];

  return (
    <div
      className={cn(
        "relative flex flex-col rounded-lg border transition-colors",
        highlight
          ? "border-amber-300 bg-amber-50/60"
          : operator
            ? "border-primary/50 bg-primary/5"
            : "border-emerald-200 bg-emerald-50/30",
      )}
    >
      {highlight ? <LoudRing /> : null}
      <Link
        // `dao.id` is the entry's asset name; `dao-read.ts` names the one case
        // where two entries share it.
        to={`/dao/${dao.id}`}
        className={cn(
          "group flex flex-wrap items-center justify-between gap-4 p-4 transition-colors",
          highlight
            ? "hover:bg-amber-50"
            : operator
              ? "hover:bg-primary/10"
              : "hover:bg-emerald-50/60",
        )}
      >
        <div className="flex min-w-[240px] flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-medium group-hover:underline">{dao.name}</h3>
            <Badge variant="accepted" className="gap-1 font-normal">
              <CircleCheck className="size-3" />
              read from the chain
            </Badge>
            {operator ? (
              <Badge className="gap-1 font-normal">
                <Users className="size-3" />
                you are one of its operators
              </Badge>
            ) : null}
            {highlight ? (
              <Badge className="animate-pulse gap-1 border-transparent bg-amber-500 font-normal text-white">
                {newest ? "the DAO you just created" : "created in this browser"}
              </Badge>
            ) : null}
          </div>
          <p className="text-sm text-muted-foreground">{dao.tagline}</p>
        </div>

        <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
          {held ? (
            <div className="flex flex-col">
              <span className="text-xs text-muted-foreground">holds</span>
              <span className="text-sm tabular-nums">
                {fmt(held.amount)} {held.asset}
                {dao.assets.length > 1 ? ` +${dao.assets.length - 1}` : ""}
              </span>
            </div>
          ) : null}
          <div className="flex flex-col">
            <span className="text-xs text-muted-foreground">operators</span>
            <span className="text-sm tabular-nums">
              {dao.operators.threshold} of {dao.operators.total}
            </span>
          </div>
          <div className="flex flex-col">
            <span className="text-xs text-muted-foreground">active proposals</span>
            <span className="text-sm tabular-nums">{active}</span>
          </div>
          <ArrowRight className="size-4 text-muted-foreground" />
        </div>
      </Link>
      {dao.address.length > 0 ? (
        <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1 border-t px-4 py-2 text-xs text-muted-foreground">
          <span className="font-mono break-all">{dao.address}</span>
          <ExplorerLink address={dao.address} />
        </p>
      ) : null}
    </div>
  );
}

/**
 * A treasury the deployment service created from this browser. Its numbers are
 * the deployment's own — read from the service's response, never from the mock —
 * and the row says so instead of borrowing a mock field it does not have (the
 * deployment reports no balance).
 */
function CreatedRow({ dao }: { dao: CreatedDao }) {
  const threshold = asNumber(dao.params.threshold);
  const operators = asList(dao.params.operators);
  const feeBps = asNumber(dao.params.feeBps);
  const adaCap = asNumber(dao.params.adaCap);
  // The service reports the treasury's own address under the role the deployment
  // record already uses for it (`addresses.wallet`), as text — a response that
  // does not carry one gets no link rather than a broken one.
  const treasuryAddress = asText(dao.addresses.wallet);

  return (
    <div className="flex flex-col rounded-lg border border-emerald-200 bg-emerald-50/30 transition-colors">
      <Link
        to={`/dao/${dao.id}`}
        className="group flex flex-wrap items-center justify-between gap-4 p-4 transition-colors hover:bg-emerald-50/60"
      >
        <div className="flex min-w-[240px] flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-medium group-hover:underline">
              Treasury <span className="font-mono text-sm">{dao.id}</span>
            </h3>
            <Badge variant="accepted" className="gap-1 font-normal">
              <CircleCheck className="size-3" />
              created here — real deployment
            </Badge>
            {dao.network.length > 0 ? (
              <Badge variant="outline" className="font-normal">
                {dao.network}
              </Badge>
            ) : null}
          </div>
          <p className="text-sm text-muted-foreground">
            Deployed to {dao.network.length > 0 ? dao.network : "the service's network"} from this
            browser; every number here comes from that deployment's response.
          </p>
          <p className="font-mono break-all text-xs text-muted-foreground">tx {dao.txId}</p>
        </div>

        <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
          {operators.length > 0 ? (
            <div className="flex flex-col">
              <span className="text-xs text-muted-foreground">operators</span>
              <span className="text-sm tabular-nums">
                {threshold ?? "M"} of {operators.length}
              </span>
            </div>
          ) : null}
          {adaCap !== undefined ? (
            <div className="flex flex-col">
              <span className="text-xs text-muted-foreground">ADA epoch cap (lovelace)</span>
              <span className="text-sm tabular-nums">{fmt(adaCap)}</span>
            </div>
          ) : null}
          {feeBps !== undefined ? (
            <div className="flex flex-col">
              <span className="text-xs text-muted-foreground">service fee</span>
              <span className="text-sm tabular-nums">{feeBps} bps</span>
            </div>
          ) : null}
          <ArrowRight className="size-4 text-muted-foreground" />
        </div>
      </Link>
      {treasuryAddress.startsWith("addr") ? (
        <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1 border-t px-4 py-2 text-xs text-muted-foreground">
          <span className="font-mono break-all">{treasuryAddress}</span>
          <ExplorerLink address={treasuryAddress} />
        </p>
      ) : null}
    </div>
  );
}

/**
 * The deployment service's own state, on the page: what it is being asked, what it
 * answered, or that it could not be reached — never a row in its place.
 */
function DirectoryNote({ state, chain }: { state: DirectoryState; chain: ChainState }) {
  if (state.status === "loading") {
    return (
      <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" />
        Checking whether any treasury has been created from this browser…
      </p>
    );
  }
  if (state.status === "ready" && state.daos.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        Nothing has been created through the deployment service at{" "}
        <span className="font-mono">{DEPLOY_URL}</span> yet.
      </p>
    );
  }
  if (state.status === "ready") return null;

  // No service is part of this build (`VITE_DEPLOY_URL` unset): the published
  // site's normal state. There is no request to report and nothing to blame.
  if (state.status === "not-configured") return null;

  // No service answered. On the deployed site that is the normal state - the
  // demo reads the chain and runs no service - so the note above the CTA says
  // what creating a DAO needs, and nothing here calls it a failure.
  if (chain.status === "ready") return null;

  // Nothing answered at all: the amber box belongs here, and the URL is the
  // diagnosis rather than a leak.
  return (
    <div className="flex flex-col gap-1 rounded-lg border border-amber-200 bg-amber-50/50 px-3 py-2">
      <Badge variant="pending" className="w-fit gap-1 font-normal">
        <AlertTriangle className="size-3" />
        created treasuries could not be listed
      </Badge>
      <p className="text-xs text-amber-900">
        The deployment service at <span className="font-mono">{DEPLOY_URL}</span> could not be
        reached: {state.message}. The entries below are the ones this site ships — nothing is
        invented to fill the gap.
      </p>
    </div>
  );
}

/**
 * Which mode the list below is in, and where its rows came from. The deployed
 * site reads the chain; when that read fails the list is the labelled mock, and
 * this says so rather than letting a fixture pass for a live treasury.
 */
function ChainNote({ chain, shown }: { chain: ChainState; shown: boolean }) {
  if (chain.status === "loading") {
    return (
      <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" />
        Reading the DAO directory from the chain at <span className="font-mono">{CHAIN_URL}</span>…
      </p>
    );
  }

  if (chain.status === "ready" && shown) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="accepted" className="gap-1 font-normal">
          <CircleCheck className="size-3" />
          chain — one directory query at <span className="font-mono">{CHAIN_URL}</span>
        </Badge>
        <span className="text-xs text-muted-foreground">
          {chain.daos.length} {chain.daos.length === 1 ? "entry" : "entries"} decoded from the
          directory
          {chain.skipped > 0
            ? `; ${chain.skipped} could not be read (an older entry's datum) and ${
                chain.skipped === 1 ? "is" : "are"
              } skipped`
            : ""}
          .
        </span>
      </div>
    );
  }

  if (chain.status === "ready") {
    return (
      <div className="flex flex-col gap-1 rounded-lg border border-amber-200 bg-amber-50/50 px-3 py-2">
        <Badge variant="pending" className="w-fit gap-1 font-normal">
          <AlertTriangle className="size-3" />
          the chain answered, but the directory is empty
        </Badge>
        <p className="text-xs text-amber-900">
          <span className="font-mono">{CHAIN_URL}</span> holds no readable entry
          {chain.skipped > 0 ? ` (${chain.skipped} skipped)` : ""}, so the rows below are the
          labelled mock.
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1 rounded-lg border border-amber-200 bg-amber-50/50 px-3 py-2">
      <Badge variant="pending" className="w-fit gap-1 font-normal">
        <AlertTriangle className="size-3" />
        the chain could not be read — showing the labelled mock
      </Badge>
      <p className="text-xs text-amber-900">
        <span className="font-mono">{CHAIN_URL}</span> could not be reached: {chain.message}. The
        rows below are the ones this site ships — sample data, no chain, nothing signed — not an
        invented live treasury.
      </p>
    </div>
  );
}

export function Landing() {
  const { state, chain } = useDaoDirectory();
  // The treasuries this session created, by address — the same record the
  // deployment writes and the panel reads. The store is newest-first, so its
  // index is also the order those rows lead in.
  const createdHere = useCreatedTreasuries();
  const createdRank = new Map(createdHere.map((entry, index) => [entry.address, index]));
  const newestAddress = createdHere[0]?.address;
  const created =
    state.status === "ready"
      ? [...state.daos].sort((a, b) => {
          const ta = Date.parse(a.createdAt);
          const tb = Date.parse(b.createdAt);
          if (Number.isNaN(ta) || Number.isNaN(tb)) return 0;
          return tb - ta;
        })
      : [];
  const chainDaos = chain.status === "ready" ? chain.daos : [];
  // The treasuries the connected wallet is an operator of, by address. The
  // operator set comes from the chain — the config instance each entry names —
  // and the comparison is against the wallet's own key hash, never against the
  // count on the card and never against this browser's record of a deployment.
  // With no wallet connected the set is empty, so nothing is marked and the
  // order below is the one it always had.
  const { state: wallet } = useWallet();
  const keyHash = wallet.status === "connected" ? wallet.read.keyHash.toLowerCase() : "";
  const operatorRows = new Set(
    keyHash.length === 0
      ? []
      : chainDaos
          .filter((dao) =>
            dao.operators.members.some((member) => member.credential.toLowerCase() === keyHash),
          )
          .map((dao) => dao.address),
  );
  // A directory holds every entry ever written to it, and a devnet keeps the
  // throwaways earlier runs left. The deployment's own names are the rows it
  // ships, so those lead; the rest still render, named by their id.
  const shown = [...chainDaos].sort((a, b) => {
    // What the connected wallet can move money in leads: it is the row the
    // visitor can act on.
    const oa = Number(!operatorRows.has(a.address));
    const ob = Number(!operatorRows.has(b.address));
    if (oa !== ob) return oa - ob;
    // Then what this session created — the newest first, so the one just made
    // is the first row the visitor sees.
    const ra = createdRank.get(a.address);
    const rb = createdRank.get(b.address);
    if (ra !== rb) {
      if (ra === undefined) return 1;
      if (rb === undefined) return -1;
      return ra - rb;
    }
    return Number(b.name !== b.id) - Number(a.name !== a.id);
  });
  const showChain = shown.length > 0;

  return (
    <Shell header={<LandingHeader />}>
      <div className="flex flex-col gap-8">
        <section className="flex flex-col gap-4">
          <h2 className="text-lg font-semibold">How a treasury is bounded</h2>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {principles.map((p) => (
              <Card key={p.title} className="gap-3">
                <CardHeader>
                  <p.icon className="size-4 text-muted-foreground" />
                  <CardTitle className="text-base">{p.title}</CardTitle>
                </CardHeader>
                <CardContent>
                  <p className="text-sm leading-relaxed text-muted-foreground">{p.body}</p>
                </CardContent>
              </Card>
            ))}
          </div>
        </section>

        <section className="flex flex-col gap-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-lg font-semibold">DAOs on the platform</h2>
          </div>
          <p className="max-w-3xl text-sm text-muted-foreground">
            A treasury labelled <span className="font-medium text-foreground">read from the
            chain</span> was found by one query to the DAO directory, and every number on it comes
            from that treasury's own UTxOs — no service of ours is involved. The illustrative
            treasuries are hand-written examples: sample data, no chain, nothing signed, and the
            list says which mode it is in.{" "}
            {DEPLOY_CONFIGURED ? (
              <>
                A treasury labelled{" "}
                <span className="font-medium text-foreground">created here</span> was deployed by
                this browser through the deployment service, to whatever network that service is
                pointed at (it names it on each row), and every number of its own comes from that
                deployment's response.
              </>
            ) : null}
          </p>
          <ChainNote chain={chain} shown={showChain} />
          <DirectoryNote state={state} chain={chain} />
          <div className="flex flex-col gap-3">
            {created.map((dao) => (
              <CreatedRow key={dao.id} dao={dao} />
            ))}
            {showChain
              ? shown.map((dao) => (
                  <ChainRow
                    key={dao.id}
                    dao={dao}
                    operator={operatorRows.has(dao.address)}
                    highlight={createdRank.has(dao.address)}
                    newest={dao.address === newestAddress}
                  />
                ))
              : daos.map((dao) => <MockRow key={dao.id} dao={dao} />)}
          </div>
        </section>
      </div>
    </Shell>
  );
}
