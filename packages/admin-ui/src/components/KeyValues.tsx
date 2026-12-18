import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** A fact in <KeyValues>. */
export interface KeyValue {
  readonly label: string;
  readonly value: ReactNode;
}

/**
 * Facts as a description list in a grid: small uppercase labels over their values. `big` sets
 * the values as large serif figures, for counts (an import's rows, updated, with errors).
 */
export function KeyValues({
  items,
  big = false,
  className,
}: {
  readonly items: readonly KeyValue[];
  readonly big?: boolean;
  readonly className?: string;
}) {
  return (
    <dl className={cn('grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-4', className)}>
      {items.map((item) => (
        <div key={item.label} className="min-w-0">
          <dt className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
            {item.label}
          </dt>
          <dd
            className={cn(
              'mt-1 text-foreground',
              big ? 'font-heading text-2xl font-semibold tabular-nums' : 'text-sm',
            )}
          >
            {item.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}
