import { AlertTriangle, CheckCircle2, Layers, ShieldQuestion } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";

const layers = [
  {
    name: "Aiken checks",
    count: "150",
    unit: "checks",
    command: "just -f on-chain/Justfile test",
    sees: "the logic, in isolation — the epoch accumulator, the rate arithmetic, the predicate on a datum, the locks a vote takes",
    blind: "the validator wrapper: parameter order, purpose dispatch, `else(_) { fail }`. A validator cannot be called from a test.",
  },
  {
    name: "Devnet flows",
    count: "140",
    unit: "flow tests",
    command: "just -f off-chain/Justfile test",
    sees: "whole transactions against a running chain — real UTxOs, real validity ranges, real ledger rejection reasons, attributed to the script that produced them. The flows are the five files under `off-chain/tests/treasury/`; the same command also runs the off-chain unit tests",
    blind: "nothing in the paths they cover; but a path has to be reachable for them to cover it at all",
  },
  {
    name: "Lean proofs",
    count: "102",
    unit: "theorems",
    command: "just -f formal-methods/Justfile verify",
    sees: "the compiled bytecode itself — the flat, not the source — so the wrapper layer the Aiken tests cannot reach is covered, for nine of the twelve validators we wrote",
    blind: "reachability: a context a proof accepts may be one the ledger can never produce",
  },
];

const findings = [
  {
    title: "The rule that admitted nothing",
    body: "Our vote-cancel cutoff located the poll by spending it, but a voting-phase poll can only be spent by ending the vote — the exact opposite of what the guard required. No validity interval satisfied both, so the fork forbade the last-second cancel and every legitimate one. The Aiken fixtures and the Lean proof both passed, because both build their own context, and a hand-built context can express a validity interval the ledger cannot produce. The devnet flow found it in one run.",
  },
  {
    title: "The unit test that would fail the real thing",
    body: "The fee cap's compiled handler also requires the wallet's registration — the input and output datums must list the script. The unit test's fixture does not, so it exercises the rate arithmetic but would fail the handler. Its green is real but narrower than it looks; the devnet flows supply the registration and the proof pins it.",
  },
];

export function Evidence() {
  return (
    <div className="flex max-w-4xl flex-col gap-6">
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <Layers className="size-4 text-muted-foreground" />
          <h2 className="text-lg font-semibold">What is actually verified</h2>
        </div>
        <p className="text-sm text-muted-foreground">
          The mock you are looking at is a rendering of this. Nothing on this page is a claim about
          the UI — it is what the contracts assert, and how.
        </p>
      </div>

      {layers.map((l) => (
        <Card key={l.name} className="gap-4">
          <CardHeader>
            <div className="flex items-baseline justify-between gap-4">
              <CardTitle>{l.name}</CardTitle>
              <div className="flex items-baseline gap-1.5">
                <span className="text-2xl font-semibold tabular-nums">{l.count}</span>
                <span className="text-xs text-muted-foreground">{l.unit}</span>
              </div>
            </div>
            <CardDescription className="font-mono text-xs">{l.command}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3 text-sm">
            <p className="flex gap-2">
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600" />
              <span>{l.sees}</span>
            </p>
            <p className="flex gap-2 text-muted-foreground">
              <ShieldQuestion className="mt-0.5 size-4 shrink-0" />
              <span>Cannot see: {l.blind}</span>
            </p>
          </CardContent>
        </Card>
      ))}

      <Separator />

      <div className="flex flex-col gap-4">
        <div className="flex items-center gap-2">
          <AlertTriangle className="size-4 text-amber-600" />
          <h2 className="text-lg font-semibold">Two things only the third layer could find</h2>
        </div>
        {findings.map((f) => (
          <Card key={f.title}>
            <CardHeader>
              <CardTitle className="text-base">{f.title}</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-sm leading-relaxed text-muted-foreground">{f.body}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      <Separator />

      <div className="flex flex-col gap-2">
        <Badge variant="outline" className="w-fit font-normal">
          how to read this mock
        </Badge>
        <p className="text-sm leading-relaxed text-muted-foreground">
          The treasury state on this site is hand-written, not read from a chain, and nothing is
          signed. The separate Wallet page is the one exception: it reads a single real balance from
          a local test network and says on screen that it is the only part of the site that does.
          Each scenario card names the flow or test that asserts the same verdict for real, so any
          claim here can be checked against the repository. Where a capability is still being built,
          the card says so instead of inventing it.
        </p>
      </div>
    </div>
  );
}
