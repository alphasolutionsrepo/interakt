'use client';

/**
 * Body of an AI summary: paragraphs and bullet lists with bold labels,
 * the title of each page it uses as a link at the end of the sentence (no numbers),
 * and a row of the cited pages' titles once the summary completes. Shared by every search experience that shows one.
 */

import { parseSummary, citedNumbers, labelCitation, type InlineRun } from '@/lib/summary-format';
import type { SearchResult, DisplayConfig } from '@/lib/api/types';
import { getItemLink, getItemTitle } from '@/app/search-interface/components/DynamicResultCard';
import { safeLink } from '@/lib/safe-link';

/** A result the summary can cite: [n] refers to the nth result sent */
interface SummarySource {
  title: string;
  href: string;
  isExternal: boolean;
}

/**
 * Where a cited page links: its own address when that is a web link, otherwise the demo's
 * page for the item (a javascript: or data: value from the index never becomes a link)
 */
function citationLink(result: SearchResult, displayConfig: DisplayConfig | null | undefined): { href: string; isExternal: boolean } {
  const link = getItemLink(result, displayConfig);
  if (safeLink(link.href)) return link;
  return { href: `/search-interface/item/${encodeURIComponent(result.id)}`, isExternal: false };
}

function linkProps(src: SummarySource) {
  return src.isExternal ? { target: '_blank', rel: 'noopener noreferrer' } : {};
}

/** A cited page: its title as a link. A page already cited in the same paragraph (`seen`) is not repeated. */
function Citation({ n, sources, seen }: { n: number; sources: SummarySource[]; seen: Set<number> }) {
  const src = sources[n - 1];
  if (!src || seen.has(n)) return null; // not a result it was given, or already shown here
  seen.add(n);
  return (
    <a
      href={src.href}
      title={src.title}
      {...linkProps(src)}
      className="ml-1 inline-block max-w-[16em] truncate align-bottom text-[0.9em] text-primary no-underline hover:underline"
    >
      {src.title}
    </a>
  );
}

function Runs({ runs, sources, seen, labelLink }: { runs: InlineRun[]; sources: SummarySource[]; seen: Set<number>; labelLink?: number | null }) {
  // A list item's lead bold label links to the page it cites, like its citation link
  const labelSource = labelLink ? sources[labelLink - 1] : undefined;
  const labelIndex = labelSource ? runs.findIndex((r) => r.kind === 'bold') : -1;
  return (
    <>
      {runs.map((r, i) =>
        r.kind === 'cite' ? (
          <Citation key={i} n={r.n} sources={sources} seen={seen} />
        ) : r.kind === 'bold' && i === labelIndex && labelSource ? (
          <a
            key={i}
            href={labelSource.href}
            {...linkProps(labelSource)}
            className="font-semibold text-foreground underline decoration-primary/30 underline-offset-2 transition-colors hover:text-primary hover:decoration-primary"
          >
            {r.text}
          </a>
        ) : r.kind === 'bold' ? (
          <strong key={i} className="font-semibold text-foreground">{r.text}</strong>
        ) : (
          <span key={i}>{r.text}</span>
        ),
      )}
    </>
  );
}

interface AISummaryContentProps {
  summary: string;
  isStreaming: boolean;
  isComplete: boolean;
  /** The results the summary was written from, in the order sent (useAISummary's sources) */
  sources: SearchResult[];
  displayConfig?: DisplayConfig | null;
  /** Text size and color of the body, e.g. "text-sm text-foreground/80" */
  className?: string;
}

export function AISummaryContent({ summary, isStreaming, isComplete, sources: summarized, displayConfig, className }: AISummaryContentProps) {
  // Citations number the results sent for summarizing, in order
  const sources: SummarySource[] = summarized.map((r) => ({
    title: getItemTitle(r, displayConfig),
    ...citationLink(r, displayConfig),
  }));
  // The follow-up line streams in before the hook strips it on completion
  const blocks = parseSummary(summary.replace(/\n?\s*FOLLOW_UP:[\s\S]*$/i, ''));
  const cited = citedNumbers(blocks).filter((n) => sources[n - 1]);

  return (
    <>
      <div className={`space-y-3 leading-relaxed ${className ?? ''}`}>
        {blocks.map((block, i) => {
          // One set per paragraph or list: a page is linked once in it
          const seen = new Set<number>();
          return block.kind === 'paragraph' ? (
            <p key={i}>
              <Runs runs={block.runs} sources={sources} seen={seen} labelLink={labelCitation(block.runs)} />
            </p>
          ) : (
            <ul key={i} className="list-disc space-y-1.5 pl-5 marker:text-muted-foreground">
              {block.items.map((item, j) => (
                <li key={j}>
                  <Runs runs={item} sources={sources} seen={seen} labelLink={labelCitation(item)} />
                </li>
              ))}
            </ul>
          );
        })}
        {isStreaming && (
          <span className="inline-block w-0.5 h-4 bg-foreground ml-0.5 animate-pulse align-middle" />
        )}
      </div>
      {/* Cited pages */}
      {isComplete && cited.length > 0 && (
        <div className="mt-4 flex flex-wrap gap-2">
          <span className="self-center text-xs font-medium text-muted-foreground mr-1">Sources</span>
          {cited.map((n) => {
            const src = sources[n - 1];
            return (
              <a
                key={n}
                href={src.href}
                {...linkProps(src)}
                className="inline-flex max-w-[280px] items-center rounded-full border border-border bg-background/60 px-2.5 py-1 text-xs text-foreground/80 transition-colors hover:bg-muted"
              >
                <span className="truncate">{src.title}</span>
              </a>
            );
          })}
        </div>
      )}
    </>
  );
}
