import {
  CircleCheckIcon,
  CircleXIcon,
  FileDownIcon,
  FileUpIcon,
  SheetIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useNavigate, useParams } from 'react-router';
import {
  unwrap,
  type ImportRow,
  type ImportRowStatus,
  type MetadataImport,
} from '../api/client.js';
import {
  IMPORT_BUSY,
  useCreateExport,
  useCreateImport,
  useImport,
  useImportList,
  useImportRows,
  useStartImport,
} from '../api/job-queries.js';
import { useApi } from '../api/queries.js';
import { useBreadcrumbs, useCan, useNotify, useUploader } from '../app/context.js';
import { TextLink } from '../components/ButtonLink.js';
import { useCursorPages } from '../components/cursor-pages.js';
import { DataTable, type DataTableColumn } from '../components/DataTable.js';
import { EmptyState } from '../components/EmptyState.js';
import { FileDrop } from '../components/FileDrop.js';
import { FormField, Input } from '../components/form.js';
import { ImportRowStatusLabel, ImportStatusLabel, IssueList } from '../components/job-labels.js';
import { KeyValues } from '../components/KeyValues.js';
import { formatDate } from '../components/labels.js';
import { PageHeader } from '../components/PageHeader.js';
import { describeError, ProblemAlert } from '../components/ProblemAlert.js';
import { SectionCard } from '../components/SectionCard.js';
import { SegmentedControl } from '../components/SegmentedControl.js';
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

function importTitle(item: Pick<MetadataImport, 'id' | 'label'>): string {
  return item.label ?? `Import ${item.id.slice(-8)}`;
}

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;

/** Choosing an edited sheet, uploading it and starting the import. */
function NewImport() {
  const [sheet, setSheet] = useState<File | null>(null);
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const createImport = useCreateImport();
  const startImport = useStartImport();
  const uploader = useUploader();
  const navigate = useNavigate();

  const submit = async () => {
    if (sheet === null) return;
    setBusy(true);
    setError(null);
    try {
      const created = await createImport({
        label: label.trim() === '' ? sheet.name : label.trim(),
        size: sheet.size,
      });
      await uploader(created.upload, sheet);
      await startImport(created.import.id);
      void navigate(`/imports/${created.import.id}`);
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SectionCard
      title="Import edited metadata"
      description="Export works as CSV, edit the sheet, and import it here. Keep the id and version columns; delete columns you do not change and their values stay as they are. If any row is invalid, nothing changes."
    >
      <form
        className="grid gap-5 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <FileDrop
          file={sheet}
          onFileChange={setSheet}
          accept=".csv,text/csv"
          icon={SheetIcon}
          title="Drop the edited CSV here"
          hint="UTF-8, at most 5,000 rows"
          buttonLabel="Choose sheet"
          removeLabel="Remove sheet"
          disabled={busy}
        />
        <div className="grid content-start gap-4">
          <FormField label="Label" optional description="The file name by default.">
            {(control) => (
              <Input
                {...control}
                value={label}
                placeholder={sheet?.name}
                onChange={(event) => {
                  setLabel(event.target.value);
                }}
              />
            )}
          </FormField>
          <Button type="submit" disabled={sheet === null || busy}>
            <FileUpIcon aria-hidden="true" />
            {busy ? 'Uploading…' : 'Import'}
          </Button>
          {error !== null && <ProblemAlert error={error} header="The import could not start" />}
        </div>
      </form>
    </SectionCard>
  );
}

const LIST_COLUMNS: DataTableColumn<MetadataImport>[] = [
  {
    id: 'label',
    header: 'Import',
    cell: (i) => <TextLink to={`/imports/${i.id}`}>{importTitle(i)}</TextLink>,
  },
  { id: 'status', header: 'Status', cell: (i) => <ImportStatusLabel value={i.status} /> },
  { id: 'rows', header: 'Rows', cell: (i) => i.rowCount, className: 'tabular-nums' },
  { id: 'updated', header: 'Updated', cell: (i) => i.updatedCount, className: 'tabular-nums' },
  { id: 'errors', header: 'Errors', cell: (i) => i.errorCount, className: 'tabular-nums' },
  { id: 'by', header: 'By', cell: (i) => i.startedBy ?? i.createdBy ?? '—' },
  {
    id: 'created',
    header: 'Created',
    cell: (i) => <span className="text-muted-foreground">{formatDate(i.createdAt)}</span>,
    className: 'text-right',
  },
];

/** CSV metadata re-imports, newest first; editors start new ones here. */
export function ImportsPage() {
  useBreadcrumbs([{ text: 'Imports', href: '/imports' }]);
  const pages = useCursorPages();
  const list = useImportList(pages.cursor);
  const canEdit = useCan('editor');
  return (
    <div className="grid gap-6">
      <PageHeader
        title="Imports"
        description="Update many works’ MODS records from an edited CSV export."
      />
      {canEdit && <NewImport />}
      <SectionCard title="Recent imports" flush>
        <DataTable
          label="Recent imports"
          columns={LIST_COLUMNS}
          items={list.data?.items}
          getRowId={(i) => i.id}
          loading={list.isPending}
          loadingText="Loading imports"
          error={list.isError ? list.error : undefined}
          onRetry={() => void list.refetch()}
          empty={
            <EmptyState
              icon={FileUpIcon}
              title="No imports yet"
              description="Export works as CSV, edit the sheet and import it to update many records at once."
            />
          }
          pagination={{ pages, nextCursor: list.data?.nextCursor }}
          className="rounded-none border-0 shadow-none"
        />
      </SectionCard>
    </div>
  );
}

type RowFilter = 'all' | 'updated' | 'problems';

/** The row status behind "With errors": refused while checking, or not applied while updating. */
const problemStatus = (item: MetadataImport): ImportRowStatus =>
  item.status === 'invalid' ? 'invalid' : 'failed';

const ROW_COLUMNS: DataTableColumn<ImportRow>[] = [
  { id: 'row', header: 'Row', cell: (r) => r.row, className: 'w-16 tabular-nums' },
  {
    id: 'status',
    header: 'Status',
    cell: (r) => <ImportRowStatusLabel value={r.status} />,
    className: 'w-32',
  },
  {
    id: 'work',
    header: 'Work',
    cell: (r) =>
      r.workId !== null ? (
        <TextLink to={`/works/${r.workId}`} className="font-mono text-[13px] whitespace-nowrap">
          {r.accessionNumber ?? r.workId}
        </TextLink>
      ) : (
        <span className="font-mono text-[13px] whitespace-nowrap">{r.accessionNumber ?? '—'}</span>
      ),
  },
  {
    id: 'version',
    header: 'Version',
    cell: (r) =>
      r.newVersion !== null
        ? `${String(r.expectedVersion ?? '?')} → ${String(r.newVersion)}`
        : (r.expectedVersion ?? '—'),
    className: 'tabular-nums whitespace-nowrap',
  },
  {
    id: 'errors',
    header: 'Problem',
    cell: (r) => <IssueList issues={r.errors} />,
    className: 'whitespace-normal min-w-64',
  },
];

function ImportRows({ item }: { item: MetadataImport }) {
  const [filter, setFilter] = useState<RowFilter>(
    item.errorCount > 0 ? 'problems' : item.status === 'completed' ? 'updated' : 'all',
  );
  const pages = useCursorPages();
  const status: ImportRowStatus | undefined =
    filter === 'updated' ? 'updated' : filter === 'problems' ? problemStatus(item) : undefined;
  const rows = useImportRows(item.id, {
    status,
    cursor: pages.cursor,
    poll: IMPORT_BUSY.includes(item.status),
  });
  return (
    <SectionCard
      title="Rows"
      flush
      actions={
        <SegmentedControl<RowFilter>
          label="Show rows"
          value={filter}
          onValueChange={(next) => {
            setFilter(next);
            pages.reset();
          }}
          segments={[
            { value: 'all', label: 'All rows', count: item.rowCount },
            { value: 'updated', label: 'Updated', count: item.updatedCount },
            { value: 'problems', label: 'With errors', count: item.errorCount },
          ]}
        />
      }
    >
      <DataTable
        label="Rows"
        columns={ROW_COLUMNS}
        items={rows.data?.items}
        getRowId={(r) => r.row}
        loading={rows.isPending}
        loadingText="Loading rows"
        error={rows.isError ? rows.error : undefined}
        onRetry={() => void rows.refetch()}
        empty={<EmptyState title="No rows to show" description="No rows have this status." />}
        pagination={{ pages, nextCursor: rows.data?.nextCursor }}
        rowClassName={(r) =>
          r.status === 'invalid' || r.status === 'failed' ? 'bg-destructive/[0.04]' : undefined
        }
        className="rounded-none border-0 shadow-none"
      />
    </SectionCard>
  );
}

/** The most works one export may name (`ExportSelection.workIds`). */
const MAX_EXPORT_WORKS = 1000;

/**
 * Starts a CSV export of the works whose rows were refused or not applied, so staff can
 * reapply their edits on the current versions; opens the Exports page.
 */
function useExportProblemWorks(item: MetadataImport) {
  const api = useApi();
  const createExport = useCreateExport();
  const notify = useNotify();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const workIds = new Set<string>();
      let cursor: string | undefined;
      do {
        const { data } = unwrap(
          await api.GET('/metadata-imports/{id}/rows', {
            params: {
              path: { id: item.id },
              query: { limit: 100, status: problemStatus(item), ...(cursor ? { cursor } : {}) },
            },
          }),
        );
        for (const row of data.items) if (row.workId !== null) workIds.add(row.workId);
        cursor = data.nextCursor ?? undefined;
      } while (cursor !== undefined && workIds.size < MAX_EXPORT_WORKS);
      if (workIds.size === 0) {
        notify({ type: 'warning', content: 'None of these rows names an existing work.' });
        return;
      }
      await createExport.mutateAsync({
        format: 'csv',
        selection: { workIds: [...workIds].slice(0, MAX_EXPORT_WORKS) },
      });
      notify({ type: 'info', content: 'Export started; it appears below when it is ready.' });
      void navigate('/exports');
    } catch (error) {
      notify({ type: 'error', content: describeError(error) });
    } finally {
      setBusy(false);
    }
  };
  return { busy, run };
}

function ExportAgain({ item }: { item: MetadataImport }) {
  const exportAgain = useExportProblemWorks(item);
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={exportAgain.busy}
      onClick={() => void exportAgain.run()}
    >
      <FileDownIcon aria-hidden="true" />
      Export these works again
    </Button>
  );
}

function Outcome({
  variant,
  title,
  children,
  action,
}: {
  variant: 'destructive' | 'success' | 'warning';
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  const Icon = { destructive: CircleXIcon, success: CircleCheckIcon, warning: TriangleAlertIcon }[
    variant
  ];
  return (
    <Alert
      variant={variant}
      className={cn(
        action !== undefined &&
          'max-sm:has-data-[slot=alert-action]:pr-4 sm:has-data-[slot=alert-action]:pr-56',
      )}
    >
      <Icon aria-hidden="true" />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{children}</AlertDescription>
      {action !== undefined && (
        <AlertAction className="max-sm:static max-sm:col-start-2 max-sm:mt-2">{action}</AlertAction>
      )}
    </Alert>
  );
}

function Progressing({ item }: { item: MetadataImport }) {
  const checking = item.status === 'validating';
  return (
    <SectionCard title={checking ? 'Checking rows' : 'Updating works'}>
      <Progress
        value={checking || item.rowCount === 0 ? null : (item.updatedCount / item.rowCount) * 100}
        aria-label={checking ? 'Checking rows' : 'Updating works'}
        className="grid gap-2"
      >
        <span className="text-sm text-foreground">
          {checking
            ? 'Checking every row against the works…'
            : `Updating works: ${String(item.updatedCount)} done…`}
        </span>
      </Progress>
    </SectionCard>
  );
}

/** One import: its progress, counts, sheet problems and per-row results. */
export function ImportPage() {
  const { id = '' } = useParams();
  const query = useImport(id);
  const item = query.data;
  useBreadcrumbs([
    { text: 'Imports', href: '/imports' },
    { text: item ? importTitle(item) : 'Import', href: `/imports/${id}` },
  ]);
  if (query.isPending) {
    return (
      <div className="grid gap-6">
        <span role="status" className="sr-only">
          Loading the import
        </span>
        <Skeleton className="h-9 w-64" />
        <Skeleton className="h-28 w-full rounded-xl" />
        <Skeleton className="h-64 w-full rounded-xl" />
      </div>
    );
  }
  if (query.isError || item === undefined) {
    return (
      <ProblemAlert
        error={query.error}
        header="The import could not be loaded"
        onRetry={() => void query.refetch()}
      />
    );
  }
  const busy = IMPORT_BUSY.includes(item.status);
  const exportAgain = item.errorCount > 0 && <ExportAgain item={item} />;
  return (
    <div className="grid gap-6">
      <PageHeader
        title={importTitle(item)}
        meta={[
          <ImportStatusLabel key="status" value={item.status} />,
          `Started ${item.startedAt !== null ? formatDate(item.startedAt) : '—'} by ${item.startedBy ?? 'unknown'}`,
        ]}
      />
      {busy && <Progressing item={item} />}
      {item.status === 'invalid' && (
        <Outcome
          variant="destructive"
          title="Nothing was changed"
          {...(exportAgain !== false ? { action: exportAgain } : {})}
        >
          {item.errorCount > 0
            ? `${plural(item.errorCount, 'row has', 'rows have')} errors. An import is all or nothing and never overwrites newer edits: fix the sheet, or export again to get the current versions and reapply your edits, then import it as a new import.`
            : 'The sheet itself has problems; see below.'}
        </Outcome>
      )}
      {item.status === 'completed' && (
        <Outcome variant="success" title="Import completed">
          {item.updatedCount} work{item.updatedCount === 1 ? ' was' : 's were'} updated, each with a
          new version in its history; {item.unchangedCount} row
          {item.unchangedCount === 1 ? ' was' : 's were'} unchanged.
        </Outcome>
      )}
      {item.status === 'completed_with_errors' && (
        <Outcome
          variant="warning"
          title="Some rows were not applied"
          {...(exportAgain !== false ? { action: exportAgain } : {})}
        >
          {item.errorCount} work{item.errorCount === 1 ? ' was' : 's were'} changed by someone else
          while the import ran; their edits were kept.
        </Outcome>
      )}
      {item.status === 'failed' && (
        <Outcome variant="destructive" title="The import failed">
          {item.updatedCount > 0
            ? `It stopped after updating ${plural(item.updatedCount, 'work')}; those keep their new versions and the rest are unchanged.`
            : 'It stopped before changing any work.'}{' '}
          See why below, then start a new import with the sheet.
        </Outcome>
      )}
      {item.issues.length > 0 && (
        <Alert variant="destructive">
          <CircleXIcon aria-hidden="true" />
          <AlertTitle>
            {item.status === 'failed' ? 'What went wrong' : 'Problems with the sheet'}
          </AlertTitle>
          <AlertDescription>
            <IssueList issues={item.issues} />
          </AlertDescription>
        </Alert>
      )}
      <SectionCard title="Summary">
        <KeyValues
          big
          items={[
            { label: 'Rows', value: item.rowCount },
            { label: 'Updated', value: item.updatedCount },
            { label: 'Unchanged', value: item.unchangedCount },
            { label: 'With errors', value: item.errorCount },
          ]}
        />
      </SectionCard>
      <ImportRows key={item.status} item={item} />
    </div>
  );
}
