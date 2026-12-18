import { AudioLinesIcon, PlayIcon } from 'lucide-react';
import { Link } from 'react-router';
import type { TranscriptMoment, WorkHit } from '../api/client.js';
import { SnippetText } from './SnippetText.js';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

/**
 * Search in what is said (video demo S3): the API matches a video or audio work by its machine
 * transcript (Amazon Transcribe), by a word of the query or by meaning, and names the moments
 * that matched. A hit then shows the best moment's words with the match marked, and a chip per
 * moment that opens the work's player there (`?t=` seconds, `&page=` for a later reel).
 */

/** Seconds as `m:ss`, or `h:mm:ss` from an hour. */
export function clockTime(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = String(whole % 60).padStart(2, '0');
  return h > 0 ? `${String(h)}:${String(m).padStart(2, '0')}:${s}` : `${String(m)}:${s}`;
}

/** Where a moment starts, in whole seconds (what `?t=` takes). */
export function momentSeconds(moment: Pick<TranscriptMoment, 'startMs'>): number {
  return Math.max(0, Math.floor(moment.startMs / 1000));
}

/** The work page with its player at the moment: `?t=<seconds>`, `&page=n` past the first canvas. */
export function momentLink(
  workId: string,
  moment: Pick<TranscriptMoment, 'startMs' | 'page'>,
): string {
  const page = moment.page !== null && moment.page > 1 ? `&page=${String(moment.page)}` : '';
  return `/works/${workId}?t=${String(momentSeconds(moment))}${page}`;
}

/** The moments a hit matched in, best first; empty from an API without transcript matches. */
export function momentsOf(work: WorkHit): readonly TranscriptMoment[] {
  return work.match?.moments ?? [];
}

/** What was said matched the query, but nothing in the record or the pictures did. */
export function matchedByTranscriptOnly(work: WorkHit): boolean {
  const match = work.match;
  return (
    match !== undefined &&
    match !== null &&
    momentsOf(work).length > 0 &&
    match.keyword === null &&
    match.image === null
  );
}

export function TranscriptMatchBadge({ className }: { readonly className?: string }) {
  return (
    <Badge variant="info" className={className}>
      <AudioLinesIcon aria-hidden="true" />
      Matched in transcript (machine)
    </Badge>
  );
}

/**
 * Under a hit: the badge, the best moment's words with the match marked, and a chip per moment
 * (at most three) opening the player there. Nothing when no transcript matched.
 */
export function TranscriptMoments({
  work,
  compact = false,
  className,
}: {
  readonly work: WorkHit;
  /** In a grid card: the quote kept to two lines. */
  readonly compact?: boolean;
  readonly className?: string;
}) {
  const moments = momentsOf(work);
  const [best] = moments;
  if (best === undefined) return null;
  const count = Math.max(work.match?.momentCount ?? moments.length, moments.length);
  const label = `${String(count)} matching ${count === 1 ? 'moment' : 'moments'}`;
  return (
    <div className={cn('mt-2', className)}>
      <TranscriptMatchBadge />
      {matchedByTranscriptOnly(work) && (
        <span className="sr-only"> Found in what is said in the recording, not in the record.</span>
      )}
      {best.text !== '' && (
        <blockquote
          className={cn(
            'mt-1.5 border-l-2 border-border pl-2.5 text-sm text-muted-foreground',
            compact ? 'line-clamp-2' : 'line-clamp-3',
          )}
        >
          <SnippetText snippet={best} />
        </blockquote>
      )}
      <ul aria-label={label} className="mt-1.5 flex flex-wrap gap-1.5">
        {moments.map((moment) => {
          const time = clockTime(momentSeconds(moment));
          return (
            <li key={`${moment.fileSetId}-${String(moment.startMs)}`}>
              <Link
                to={momentLink(work.id, moment)}
                aria-label={`Play from ${time}${moment.page !== null && moment.page > 1 ? `, part ${String(moment.page)}` : ''}`}
                className="inline-flex h-7 items-center gap-1 rounded-full bg-secondary px-2.5 font-mono text-[12px] text-foreground ring-1 ring-border hover:ring-primary/60 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
              >
                <PlayIcon aria-hidden="true" className="size-3 fill-current" />
                {time}
              </Link>
            </li>
          );
        })}
        {count > moments.length && (
          <li className="grid h-7 place-items-center px-1 text-[12px] text-muted-foreground">
            +{String(count - moments.length)}
          </li>
        )}
      </ul>
    </div>
  );
}
