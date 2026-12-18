import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { SectionTitle } from './PageHeader.js';

/**
 * A titled panel of a page (a form, a summary, a list): a card with a serif `<h2>`, an optional
 * `count` after the title (e.g. "4 works"), a description and actions on the right. `flush` drops the body padding and rules off the header,
 * for a table or list that runs to the card's edges.
 */
export function SectionCard({
  title,
  count,
  description,
  actions,
  flush = false,
  className,
  children,
}: {
  readonly title: string;
  readonly count?: ReactNode;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
  readonly flush?: boolean;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className={cn('overflow-hidden rounded-xl border bg-card shadow-xs', className)}
    >
      <header
        className={cn(
          'flex flex-wrap items-start justify-between gap-3 px-5 pt-4',
          flush ? 'border-b pb-3.5' : 'pb-0',
        )}
      >
        <SectionTitle {...(description !== undefined ? { description } : {})}>
          {title}
          {count !== undefined && (
            <span className="ml-1.5 font-sans text-sm font-normal text-muted-foreground">
              {count}
            </span>
          )}
        </SectionTitle>
        {actions !== undefined && (
          <div className="flex flex-wrap items-center gap-2">{actions}</div>
        )}
      </header>
      <div className={flush ? undefined : 'px-5 py-4'}>{children}</div>
    </section>
  );
}
