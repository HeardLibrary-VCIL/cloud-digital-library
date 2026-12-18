import { useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

/** A section of the page the index links to (the element with this `id`). */
export interface IndexEntry {
  readonly id: string;
  readonly title: string;
  /** How many items it holds. */
  readonly count?: number;
  /** Errors inside it, shown as "n to fix". */
  readonly problems?: number;
}

/** The entry whose section is nearest the top of the viewport, as the page scrolls. */
function useActiveEntry(ids: readonly string[]): string | undefined {
  const [active, setActive] = useState<string>();
  const key = ids.join(' ');
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const visible = new Set<string>();
    const order = key.split(' ');
    const observer = new IntersectionObserver(
      (records) => {
        for (const record of records) {
          if (record.isIntersecting) visible.add(record.target.id);
          else visible.delete(record.target.id);
        }
        const first = order.find((id) => visible.has(id));
        if (first !== undefined) setActive(first);
      },
      // Below the sticky top bar, the upper part of the viewport.
      { rootMargin: '-64px 0px -45% 0px' },
    );
    for (const id of order) {
      const element = document.getElementById(id);
      if (element !== null) observer.observe(element);
    }
    return () => {
      observer.disconnect();
    };
  }, [key]);
  return active;
}

/**
 * "On this page": links to the sections of a long form, with item counts and error badges, and
 * the section in view highlighted. Following a link calls `onSelect` (e.g. to open a closed
 * `FormSection`), then scrolls to the section and moves focus to its first button (its toggle).
 */
export function SectionIndex({
  entries,
  onSelect,
  label = 'On this page',
  className,
}: {
  readonly entries: readonly IndexEntry[];
  readonly onSelect?: (id: string) => void;
  readonly label?: string;
  readonly className?: string;
}) {
  const active = useActiveEntry(entries.map((entry) => entry.id));
  return (
    <nav aria-label={label} className={cn('grid content-start gap-0.5 text-sm', className)}>
      <p
        aria-hidden="true"
        className="mb-1 px-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase"
      >
        {label}
      </p>
      {entries.map((entry) => (
        <a
          key={entry.id}
          href={`#${entry.id}`}
          {...(entry.id === active ? { 'aria-current': 'location' as const } : {})}
          onClick={(event) => {
            event.preventDefault();
            onSelect?.(entry.id);
            requestAnimationFrame(() => {
              const section = document.getElementById(entry.id);
              section?.scrollIntoView({ block: 'start' });
              section?.querySelector('button')?.focus({ preventScroll: true });
            });
          }}
          className={cn(
            'flex items-center justify-between gap-2 rounded-md px-2 py-1 text-foreground/85 hover:bg-secondary hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
            entry.id === active && 'bg-secondary font-medium text-foreground',
          )}
        >
          <span className="truncate">{entry.title}</span>{' '}
          {entry.problems !== undefined && entry.problems > 0 ? (
            <Badge variant="destructive">{entry.problems} to fix</Badge>
          ) : (
            entry.count !== undefined &&
            entry.count > 0 && (
              <span className="text-xs text-muted-foreground tabular-nums">{entry.count}</span>
            )
          )}
        </a>
      ))}
    </nav>
  );
}
