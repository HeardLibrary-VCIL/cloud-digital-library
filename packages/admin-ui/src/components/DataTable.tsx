import { ChevronLeftIcon, ChevronRightIcon } from 'lucide-react';
import type { Key, ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { cn } from '@/lib/utils';
import type { CursorPages } from './cursor-pages.js';
import { ProblemAlert } from './ProblemAlert.js';

export interface DataTableColumn<T> {
  readonly id: string;
  /** Column heading; use `<span className="sr-only">` for a column without a visible one. */
  readonly header: ReactNode;
  readonly cell: (item: T) => ReactNode;
  /** Classes of the column's header and cells, e.g. a width or `text-right`. */
  readonly className?: string;
}

/**
 * A list of records in a card: column headings, one row per item, and the states every list has:
 * loading (skeleton rows, announced), failed (the problem and Retry), empty (`empty`, usually an
 * <EmptyState>, in place of the table). `pagination` adds Previous/Next over keyset cursors (see `useCursorPages`).
 * `label` names the table for assistive technology; `toolbar` sits above it inside the card and
 * `footer` below it (e.g. an add form).
 */
export function DataTable<T>({
  label,
  columns,
  items,
  getRowId,
  loading = false,
  loadingText = 'Loading…',
  error,
  onRetry,
  empty,
  toolbar,
  footer,
  pagination,
  rowClassName,
  className,
}: {
  readonly label: string;
  readonly columns: readonly DataTableColumn<T>[];
  readonly items: readonly T[] | undefined;
  readonly getRowId: (item: T) => Key;
  readonly loading?: boolean;
  readonly loadingText?: string;
  readonly error?: unknown;
  readonly onRetry?: () => void;
  readonly empty?: ReactNode;
  readonly toolbar?: ReactNode;
  readonly footer?: ReactNode;
  readonly pagination?: {
    readonly pages: CursorPages;
    readonly nextCursor: string | null | undefined;
  };
  readonly rowClassName?: (item: T) => string | undefined;
  readonly className?: string;
}) {
  const rows = items ?? [];
  const failed = error !== undefined && error !== null;
  let body: ReactNode;
  if (loading && rows.length === 0) {
    body = (
      <>
        {[0, 1, 2].map((row) => (
          <TableRow key={row} className="hover:bg-transparent">
            {columns.map((column) => (
              <TableCell key={column.id} className={column.className}>
                <Skeleton className="h-4 w-full max-w-40" />
              </TableCell>
            ))}
          </TableRow>
        ))}
      </>
    );
  } else {
    body = rows.map((item) => (
      <TableRow key={getRowId(item)} className={rowClassName?.(item)}>
        {columns.map((column) => (
          <TableCell key={column.id} className={column.className}>
            {column.cell(item)}
          </TableCell>
        ))}
      </TableRow>
    ));
  }

  const isEmpty = !loading && !failed && rows.length === 0;
  const table = (
    <Table aria-label={label} aria-busy={loading || undefined}>
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          {columns.map((column) => (
            <TableHead key={column.id} className={column.className}>
              {column.header}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>{body}</TableBody>
    </Table>
  );

  return (
    <div className={cn('overflow-hidden rounded-xl border bg-card shadow-xs', className)}>
      {toolbar !== undefined && <div className="border-b px-4 py-3">{toolbar}</div>}
      {failed && (
        <div className="p-4">
          <ProblemAlert error={error} {...(onRetry !== undefined ? { onRetry } : {})} />
        </div>
      )}
      {loading && (
        <span role="status" className="sr-only">
          {loadingText}
        </span>
      )}
      {isEmpty
        ? // No column headings: on a phone they would scroll the message out of view.
          (empty ?? (
            <p className="px-4 py-10 text-center text-muted-foreground">Nothing here yet.</p>
          ))
        : !failed || rows.length > 0
          ? table
          : null}
      {pagination !== undefined && (
        <CursorPager
          pages={pagination.pages}
          nextCursor={pagination.nextCursor}
          className="border-t"
        />
      )}
      {footer !== undefined && <div className="border-t px-4 py-4">{footer}</div>}
    </div>
  );
}

/**
 * Previous/Next over keyset cursors (the API has no page numbers or totals): Next is enabled
 * while the API reports another page or one was already visited.
 */
export function CursorPager({
  pages,
  nextCursor,
  className,
}: {
  readonly pages: CursorPages;
  readonly nextCursor: string | null | undefined;
  readonly className?: string;
}) {
  const page = pages.currentPageIndex;
  const hasNext = page < pages.pagesCount || (nextCursor !== null && nextCursor !== undefined);
  if (page === 1 && !hasNext) return null;
  return (
    <nav
      aria-label="Pages"
      className={cn(
        'flex items-center justify-between gap-3 px-4 py-3 text-[13px] text-muted-foreground',
        className,
      )}
    >
      <span>Page {page}</span>
      <div className="flex gap-1">
        <Button
          variant="outline"
          size="sm"
          disabled={page === 1}
          onClick={() => {
            pages.go(page - 1, nextCursor);
          }}
        >
          <ChevronLeftIcon aria-hidden="true" />
          Previous
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={!hasNext}
          onClick={() => {
            pages.go(page + 1, nextCursor);
          }}
        >
          Next
          <ChevronRightIcon aria-hidden="true" />
        </Button>
      </div>
    </nav>
  );
}
