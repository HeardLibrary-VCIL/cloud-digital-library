import { StarIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { StatusBadge } from '../../components/StatusBadge.js';

/** Pieces the collection screens share: publishing badges and the save bar. */

function Dot() {
  return <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />;
}

/** "Published" (green) or "Not published" (amber), as a pill. */
export function PublishedLabel({ published }: { published: boolean }) {
  return published ? (
    <StatusBadge tone="success" appearance="pill" icon={null}>
      <Dot />
      Published
    </StatusBadge>
  ) : (
    <StatusBadge tone="warning" appearance="pill" icon={null}>
      <Dot />
      Not published
    </StatusBadge>
  );
}

/** "Featured" (on the public home page), as a brand pill. */
export function FeaturedLabel() {
  return (
    <StatusBadge tone="brand" appearance="pill" icon={StarIcon}>
      Featured
    </StatusBadge>
  );
}

/**
 * The bar at the bottom of an edit screen: what is unsaved (with an amber dot) and the actions.
 * It sticks to the bottom of the window while the form scrolls (on phones, just above the tab
 * bar) and ends flush with the bottom of the page.
 */
export function SaveBar({ status, children }: { status: ReactNode; children: ReactNode }) {
  return (
    <div className="sticky bottom-[calc(2.75rem+max(0.75rem,env(safe-area-inset-bottom)))] z-10 -mx-4 -mb-10 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-y bg-card/95 px-4 py-3 backdrop-blur sm:-mx-8 sm:px-8 md:bottom-0 md:border-b-0">
      <p role="status" className="flex min-w-0 items-center gap-2 text-sm text-foreground">
        {status}
      </p>
      <div className="flex gap-2">{children}</div>
    </div>
  );
}

/** "1 unsaved change: Published" for the save bar, or that everything is saved. */
export function unsavedText(fields: readonly string[]): ReactNode {
  if (fields.length === 0) {
    return <span className="text-muted-foreground">All changes saved</span>;
  }
  return (
    <>
      <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-warning" />
      <span className="truncate">
        {fields.length} unsaved {fields.length === 1 ? 'change' : 'changes'}: {fields.join(', ')}
      </span>
    </>
  );
}
