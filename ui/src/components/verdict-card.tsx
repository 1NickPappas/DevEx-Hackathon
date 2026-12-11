import { CheckCircle2, FileCode2, Quote, XCircle } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardFooter, CardHeader } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { cn } from "@/lib/utils";
import type { Scenario } from "@/mock/scenarios";

export function VerdictCard({ scenario }: { scenario: Scenario }) {
  const accepted = scenario.verdict === "accepted";

  return (
    <Card className="gap-0 overflow-hidden py-0">
      <CardHeader className="gap-3 border-b bg-muted/30 py-5">
        <div className="flex items-start justify-between gap-4">
          <div className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">{scenario.actor}</span>
            <h2 className="text-lg font-semibold leading-tight">{scenario.title}</h2>
          </div>
          <Badge variant={accepted ? "accepted" : "refused"} className="shrink-0 gap-1">
            {accepted ? <CheckCircle2 className="size-3.5" /> : <XCircle className="size-3.5" />}
            {accepted ? "accepted" : "refused on-chain"}
          </Badge>
        </div>
        <p className="max-w-3xl text-sm text-muted-foreground">{scenario.intent}</p>
      </CardHeader>

      <CardContent className="flex flex-col gap-6 py-6">
        <section className="flex flex-col gap-3">
          <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            The transaction that was built
          </h3>
          <ul className="flex flex-col divide-y rounded-lg border">
            {scenario.attempt.map((line, i) => (
              <li
                key={i}
                className={cn(
                  "flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-2.5 text-sm",
                  line.blame && "bg-rose-50",
                )}
              >
                <span
                  className={cn(
                    "w-24 shrink-0 font-mono text-xs uppercase",
                    line.blame ? "text-rose-700" : "text-muted-foreground",
                  )}
                >
                  {line.role}
                </span>
                <span className={cn("font-mono text-xs", line.blame && "font-medium text-rose-900")}>
                  {line.value}
                </span>
                {line.note ? (
                  <span className="text-xs text-muted-foreground">— {line.note}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </section>

        <Separator />

        <section className="flex flex-col gap-3">
          <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            The rule that decided it
          </h3>
          <blockquote className="flex gap-3 rounded-lg border-l-2 border-l-primary bg-muted/40 px-4 py-3">
            <Quote className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <p className="text-sm italic">{scenario.rule}</p>
          </blockquote>
          <p className="max-w-3xl text-sm leading-relaxed text-muted-foreground">{scenario.why}</p>
        </section>
      </CardContent>

      <CardFooter className="border-t bg-muted/30 py-3">
        <p className="flex items-start gap-2 text-xs text-muted-foreground">
          <FileCode2 className="mt-0.5 size-3.5 shrink-0" />
          <span>{scenario.provenance}</span>
        </p>
      </CardFooter>
    </Card>
  );
}
