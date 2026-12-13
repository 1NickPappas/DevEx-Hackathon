import type { ComponentType } from "react";
import { Link, Navigate, useParams } from "react-router-dom";
import { BookOpen } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Shell } from "@/components/shell";
import { cn } from "@/lib/utils";

import Walkthrough from "@/docs/walkthrough.mdx";
import CreateADao from "@/docs/create-a-dao.mdx";
import GettingASay from "@/docs/getting-a-say.mdx";
import IsThisReal from "@/docs/is-this-real.mdx";
import TryTheDemo from "@/docs/try-the-demo.mdx";
import WhatIsThis from "@/docs/what-is-this.mdx";
import WhatYouCanDo from "@/docs/what-you-can-do.mdx";
import WhoDoesWhat from "@/docs/who-does-what.mdx";
import WhyMoneyCannotLeave from "@/docs/why-money-cannot-leave.mdx";
import WordsWeUse from "@/docs/words-we-use.mdx";

type DocPage = { slug: string; title: string; Content: ComponentType };

/** The guide, in reading order. The order here is the order in the sidebar. */
export const docs: DocPage[] = [
  { slug: "walkthrough", title: "Walkthrough: your first DAO", Content: Walkthrough },
  { slug: "what-is-this", title: "What is this?", Content: WhatIsThis },
  { slug: "what-you-can-do", title: "What you can do here", Content: WhatYouCanDo },
  { slug: "create-a-dao", title: "Create a DAO", Content: CreateADao },
  { slug: "getting-a-say", title: "Getting a say", Content: GettingASay },
  { slug: "who-does-what", title: "Who does what", Content: WhoDoesWhat },
  { slug: "why-money-cannot-leave", title: "Why the money cannot just leave", Content: WhyMoneyCannotLeave },
  { slug: "try-the-demo", title: "Try the live demo", Content: TryTheDemo },
  { slug: "is-this-real", title: "Is this real?", Content: IsThisReal },
  { slug: "words-we-use", title: "Words we use", Content: WordsWeUse },
];

const firstDoc = docs[0];

function DocsHeader() {
  return (
    <header className="border-b bg-card">
      <div className="mx-auto flex max-w-[1400px] flex-col gap-3 px-6 py-8">
        <div className="flex flex-wrap items-center gap-2">
          <BookOpen className="size-5 text-muted-foreground" />
          <span className="text-sm font-medium">The guide</span>
          <Badge variant="outline" className="font-normal">
            sample data — the mock is hand-written; a DAO you deploy here is real and labelled
          </Badge>
        </div>
        <h1 className="text-2xl font-semibold tracking-tight">New to all this? Start here.</h1>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Ten short pages, plain words, one idea at a time. No blockchain knowledge needed.
        </p>
      </div>
    </header>
  );
}

export function Docs() {
  const { slug } = useParams();
  const page = slug === undefined ? firstDoc : docs.find((d) => d.slug === slug);

  if (!page) return <Navigate to="/docs" replace />;

  const index = docs.indexOf(page);
  const prev = index > 0 ? docs[index - 1] : undefined;
  const next = index < docs.length - 1 ? docs[index + 1] : undefined;

  return (
    <Shell header={<DocsHeader />}>
      <div className="grid max-w-[1100px] gap-8 md:grid-cols-[240px_1fr]">
        <aside className="flex flex-col gap-1 md:sticky md:top-6 md:h-fit">
          <p className="px-3 pb-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">
            Guide
          </p>
          {docs.map((d) => {
            const current = d.slug === page.slug;
            return (
              <Link
                key={d.slug}
                to={`/docs/${d.slug}`}
                aria-current={current ? "page" : undefined}
                className={cn(
                  "rounded-md px-3 py-1.5 text-sm transition-colors",
                  current
                    ? "bg-muted font-medium text-foreground"
                    : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                )}
              >
                {d.title}
              </Link>
            );
          })}
        </aside>

        <div className="flex max-w-2xl flex-col">
          <article className="docs-prose">
            <page.Content />
          </article>

          <nav className="mt-10 flex items-start justify-between gap-4 border-t pt-4 text-sm">
            {prev ? (
              <Link to={`/docs/${prev.slug}`} className="text-muted-foreground hover:text-foreground">
                ← {prev.title}
              </Link>
            ) : (
              <span />
            )}
            {next ? (
              <Link
                to={`/docs/${next.slug}`}
                className="text-right font-medium hover:underline"
              >
                {next.title} →
              </Link>
            ) : (
              <span />
            )}
          </nav>
        </div>
      </div>
    </Shell>
  );
}
