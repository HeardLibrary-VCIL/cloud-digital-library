import { CircleCheckIcon, ListIcon } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { BatchDetail, BatchRow, Issue } from '../../api/client.js';
import { BATCH_BUSY, useBatchRows } from '../../api/job-queries.js';
import { TextLink } from '../../components/ButtonLink.js';
import { useCursorPages } from '../../components/cursor-pages.js';
import { CursorPager, DataTable, type DataTableColumn } from '../../components/DataTable.js';
import type { CursorPages } from '../../components/cursor-pages.js';
import { EmptyState } from '../../components/EmptyState.js';
import { RowStatusLabel } from '../../components/job-labels.js';
import { SectionCard } from '../../components/SectionCard.js';
import { SegmentedControl } from '../../components/SegmentedControl.js';
import { useIsMobile } from '@/hooks/use-mobile';
import { cn } from '@/lib/utils';

type Filter = 'all' | 'problems';

/** The sheet's title column, shown under the work's accession number. */
const TITLE_COLUMN = 'titleInfo.title';

/**
 * One validator or workflow issue: where (column, repeat), what, and its code. A warning (ADR
 * 0056) says so before its message: it does not make the row invalid.
 */
function Problem({
  issue,
  warning = false,
}: {
  readonly issue: Issue;
  readonly warning?: boolean;
}) {
  const where = [
    issue.column,
    issue.repeat !== undefined ? `repeat ${String(issue.repeat)}` : undefined,
  ]
    .filter((part) => part !== undefined)
    .join(', ');
  return (
    <div className="grid gap-0.5">
      {where !== '' && (
        <p className="font-mono text-[13px] font-semibold [overflow-wrap:anywhere]">{where}</p>
      )}
      <p className="text-sm">
        {warning && <span className="font-semibold">Warning: </span>}
        {issue.message}
      </p>
      <p className="text-[13px] text-muted-foreground">{issue.code}</p>
    </div>
  );
}

/** A row's errors, then what validation warns about without refusing. */
function Problems({ row }: { readonly row: BatchRow }) {
  const warnings = row.data.warnings ?? [];
  if (row.errors.length === 0 && warnings.length === 0) {
    return <span className="text-muted-foreground">—</span>;
  }
  return (
    <ul className="grid gap-3">
      {row.errors.map((issue, index) => (
        <li key={`error-${String(index)}`}>
          <Problem issue={issue} />
        </li>
      ))}
      {warnings.map((issue, index) => (
        <li key={`warning-${String(index)}`}>
          <Problem issue={issue} warning />
        </li>
      ))}
    </ul>
  );
}

/** Whether a row has anything for the Problem column: an error or a warning. */
function hasProblems(row: BatchRow): boolean {
  return row.errors.length > 0 || (row.data.warnings?.length ?? 0) > 0;
}

function WorkCell({ row }: { readonly row: BatchRow }) {
  const accession = row.data.workAccessionNumber;
  const title = row.data.cells[TITLE_COLUMN];
  return (
    <div className="min-w-0">
      {row.workId !== null ? (
        <TextLink to={`/works/${row.workId}`} className="font-mono text-[13px]">
          {accession ?? row.workId}
        </TextLink>
      ) : (
        <p className="font-mono text-[13px]">{accession ?? '—'}</p>
      )}
      {title !== undefined && <p className="text-[13px] text-muted-foreground">{title}</p>}
    </div>
  );
}

function FileCell({ row }: { readonly row: BatchRow }) {
  const details = [
    row.data.fileAccessionNumber,
    row.data.role !== undefined ? `role ${row.data.role}` : undefined,
  ].filter((part) => part !== undefined);
  return (
    <div className="min-w-0">
      <p className="font-mono text-[13px] [overflow-wrap:anywhere]">{row.data.filename ?? '—'}</p>
      {details.length > 0 && (
        <p className="text-[13px] text-muted-foreground">{details.join(' · ')}</p>
      )}
    </div>
  );
}

const failed = (row: BatchRow) => row.status === 'invalid' || row.status === 'failed';

/** The sheet's rows: their status, the work and file each makes, and what went wrong. */
export function RowsPanel({ batch }: { readonly batch: BatchDetail }) {
  const [filter, setFilter] = useState<Filter>(
    batch.status === 'invalid' || batch.status === 'completed_with_errors' ? 'problems' : 'all',
  );
  const pages = useCursorPages();
  const mobile = useIsMobile();
  const processing = !['created', 'validating', 'invalid', 'valid'].includes(batch.status);
  const problemStatus = processing ? 'failed' : 'invalid';
  const problemCount = processing ? (batch.rowCounts.failed ?? 0) : batch.errorCount;
  const rows = useBatchRows(batch.id, {
    status: filter === 'problems' ? problemStatus : undefined,
    cursor: pages.cursor,
    poll: BATCH_BUSY.includes(batch.status),
  });
  const items = rows.data?.items;
  const showProblems = items?.some(hasProblems) ?? false;

  // Rows with several problems are tall; their other cells then line up at the top.
  const top = showProblems ? 'align-top' : '';
  const columns: DataTableColumn<BatchRow>[] = [
    { id: 'row', header: 'Row', className: cn('w-14 tabular-nums', top), cell: (r) => r.row },
    {
      id: 'status',
      header: 'Status',
      className: top,
      cell: (r) => <RowStatusLabel value={r.status} />,
    },
    {
      id: 'work',
      header: 'Work',
      className: cn('min-w-36', top),
      cell: (r) => <WorkCell row={r} />,
    },
    {
      id: 'file',
      header: 'File',
      className: cn('min-w-44', top),
      cell: (r) => <FileCell row={r} />,
    },
    ...(showProblems
      ? [
          {
            id: 'problem',
            header: 'Problem',
            className: 'min-w-64 align-top whitespace-normal',
            cell: (r: BatchRow) => <Problems row={r} />,
          },
        ]
      : []),
  ];

  const empty =
    filter === 'problems' ? (
      <EmptyState
        icon={CircleCheckIcon}
        title={processing ? 'No failed rows' : 'No rows with errors'}
        className="py-8"
      />
    ) : (
      <EmptyState
        icon={ListIcon}
        title="No rows yet"
        description="Upload a sheet and validate it; its rows appear here."
        className="py-8"
      />
    );

  return (
    <SectionCard
      title="Rows"
      flush
      actions={
        <SegmentedControl<Filter>
          label="Show rows"
          value={filter}
          onValueChange={(next) => {
            setFilter(next);
            pages.reset();
          }}
          segments={[
            { value: 'all', label: 'All rows', count: batch.rowCount },
            {
              value: 'problems',
              label: processing ? 'Failed' : 'With errors',
              count: problemCount,
            },
          ]}
        />
      }
    >
      {mobile ? (
        <RowList
          rows={items}
          loading={rows.isPending}
          error={rows.isError ? rows.error : undefined}
          onRetry={() => void rows.refetch()}
          empty={empty}
          pages={pages}
          nextCursor={rows.data?.nextCursor}
        />
      ) : (
        <DataTable<BatchRow>
          label="Rows"
          className="rounded-none border-0 shadow-none"
          columns={columns}
          items={items}
          getRowId={(r) => r.row}
          loading={rows.isPending || (rows.isFetching && rows.isPlaceholderData)}
          loadingText="Loading rows"
          error={rows.isError ? rows.error : undefined}
          onRetry={() => void rows.refetch()}
          rowClassName={(r) => (failed(r) ? 'bg-destructive/[0.04]' : undefined)}
          empty={empty}
          pagination={{ pages, nextCursor: rows.data?.nextCursor }}
        />
      )}
    </SectionCard>
  );
}

/** Phone layout: one line per row with its status, and the problems below. */
function RowList({
  rows,
  loading,
  error,
  onRetry,
  empty,
  pages,
  nextCursor,
}: {
  readonly rows: readonly BatchRow[] | undefined;
  readonly loading: boolean;
  readonly error: unknown;
  readonly onRetry: () => void;
  readonly empty: ReactNode;
  readonly pages: CursorPages;
  readonly nextCursor: string | null | undefined;
}) {
  if (error !== undefined || loading || rows === undefined || rows.length === 0) {
    // The table handles loading, failure and empty the same way on every width.
    return (
      <DataTable<BatchRow>
        label="Rows"
        className="rounded-none border-0 shadow-none"
        columns={[{ id: 'row', header: 'Row', cell: (r) => r.row }]}
        items={rows}
        getRowId={(r) => r.row}
        loading={loading}
        loadingText="Loading rows"
        error={error}
        onRetry={onRetry}
        empty={empty}
      />
    );
  }
  return (
    <>
      <ul aria-label="Rows" className="divide-y">
        {rows.map((row) => (
          <li
            key={row.row}
            className={failed(row) ? 'bg-destructive/[0.04] px-4 py-3' : 'px-4 py-3'}
          >
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <p className="font-mono text-[13px]">
                  <span className="text-muted-foreground">Row {row.row} · </span>
                  {row.workId !== null ? (
                    <TextLink to={`/works/${row.workId}`}>
                      {row.data.workAccessionNumber ?? row.workId}
                    </TextLink>
                  ) : (
                    (row.data.workAccessionNumber ?? '—')
                  )}
                </p>
                <p className="truncate text-[13px] text-muted-foreground">
                  {row.data.filename ?? '—'}
                </p>
              </div>
              <RowStatusLabel value={row.status} />
            </div>
            {hasProblems(row) && (
              <div className="mt-2">
                <Problems row={row} />
              </div>
            )}
          </li>
        ))}
      </ul>
      <CursorPager pages={pages} nextCursor={nextCursor} className="border-t" />
    </>
  );
}
