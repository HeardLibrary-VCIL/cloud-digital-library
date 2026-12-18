import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * The bar at the bottom of an edit form that stays in view while the form scrolls: a status
 * line (a live region, so "2 unsaved changes" and "Fix the 1 highlighted field" are announced)
 * and the form's buttons. It spans the page's padding (`-mx-4 sm:-mx-8`, the shell's `<main>`)
 * and sits above the phone tab bar. Put it last inside the `<form>`.
 */
export function SaveBar({
  status,
  dirty = false,
  tone = 'default',
  actions,
  className,
}: {
  readonly status: ReactNode;
  /** Shows the "unsaved" dot. */
  readonly dirty?: boolean;
  /** `error` colours the status line, e.g. while fields need fixing. */
  readonly tone?: 'default' | 'error';
  readonly actions: ReactNode;
  readonly className?: string;
}) {
  return (
    <div
      data-slot="save-bar"
      className={cn(
        'sticky bottom-14 z-10 -mx-4 mt-6 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t bg-card/95 px-4 py-3 backdrop-blur sm:-mx-8 sm:px-8 md:bottom-0 md:-mb-10',
        className,
      )}
    >
      <p
        role="status"
        className={cn(
          'flex min-w-0 items-center gap-2 text-sm',
          tone === 'error' ? 'text-destructive' : 'text-foreground',
        )}
      >
        {dirty && <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-warning" />}
        <span>{status}</span>
      </p>
      <div className="flex flex-1 justify-end gap-2 max-sm:*:flex-1 sm:flex-none">{actions}</div>
    </div>
  );
}
