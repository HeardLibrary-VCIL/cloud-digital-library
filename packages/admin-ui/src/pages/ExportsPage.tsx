import { DownloadIcon, FileDownIcon, FileTextIcon, SearchIcon, SheetIcon } from 'lucide-react';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import type { Collection, Export, ExportFormat } from '../api/client.js';
import { useCreateExport, useExportDownload, useExportList } from '../api/job-queries.js';
import { useAllCollections } from '../api/queries.js';
import { useBreadcrumbs, useNotify, useOpenUrl } from '../app/context.js';
import { useCursorPages } from '../components/cursor-pages.js';
import { DataTable, type DataTableColumn } from '../components/DataTable.js';
import { EmptyState } from '../components/EmptyState.js';
import { FormField, Select } from '../components/form.js';
import { ExportStatusLabel } from '../components/job-labels.js';
import { formatBytes, formatDate } from '../components/labels.js';
import { PageHeader } from '../components/PageHeader.js';
import { describeError, ProblemAlert } from '../components/ProblemAlert.js';
import { RadioCards } from '../components/RadioCards.js';
import { SectionCard } from '../components/SectionCard.js';
import { StatusBadge } from '../components/StatusBadge.js';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Progress } from '@/components/ui/progress';

/** The collection select's "no filter" value. */
const ANY = 'any';

const FORMATS = [
  {
    value: 'csv',
    label: 'CSV sheet',
    icon: SheetIcon,
    description:
      'One row per work with every MODS column; edit it and import it on the Imports page.',
  },
  {
    value: 'mods',
    label: 'MODS XML (zip)',
    icon: FileTextIcon,
    description: 'One MODS 3.8 document per work, named by accession number.',
  },
] as const;

function describeSelection(selection: Export['selection'], collections: readonly Collection[]) {
  const parts = [
    selection.q !== undefined ? `keywords “${selection.q}”` : undefined,
    selection.collectionId !== undefined
      ? `collection ${collections.find((c) => c.id === selection.collectionId)?.title ?? selection.collectionId}`
      : undefined,
    selection.workIds !== undefined
      ? `${String(selection.workIds.length)} chosen works`
      : undefined,
  ].filter((part) => part !== undefined);
  return parts.length === 0 ? 'All works' : parts.join(', ');
}

function ExportStatus({ item }: { item: Export }) {
  if (item.status === 'running') {
    return (
      <StatusBadge tone="busy">
        Exporting {item.processedCount} of {item.workCount}
      </StatusBadge>
    );
  }
  return (
    <div className="grid gap-0.5">
      <ExportStatusLabel value={item.status} />
      {item.error !== null && (
        <p className="text-[13px] whitespace-normal text-muted-foreground">{item.error}</p>
      )}
    </div>
  );
}

/**
 * Metadata exports (slice S9, ADR 0027): a CSV sheet to edit and import again, or a zip of MODS
 * XML documents. Any signed-in staff member may export; the list shows everyone's exports.
 */
export function ExportsPage() {
  useBreadcrumbs([{ text: 'Exports', href: '/exports' }]);
  const [params] = useSearchParams();
  const [format, setFormat] = useState<ExportFormat>('csv');
  const [q, setQ] = useState(params.get('q') ?? '');
  const [collectionId, setCollectionId] = useState(params.get('collection') ?? ANY);
  const pages = useCursorPages();
  const list = useExportList(pages.cursor);
  const collections = useAllCollections();
  const create = useCreateExport();
  const download = useExportDownload();
  const openUrl = useOpenUrl();
  const notify = useNotify();
  const [downloading, setDownloading] = useState<string | null>(null);

  const submit = () => {
    const keywords = q.trim();
    create.mutate(
      {
        format,
        selection: {
          ...(keywords !== '' ? { q: keywords } : {}),
          ...(collectionId !== ANY ? { collectionId } : {}),
        },
      },
      {
        onSuccess: () => {
          pages.reset();
          notify({ type: 'info', content: 'Export started; it appears below when it is ready.' });
        },
      },
    );
  };

  const fetchFile = async (id: string) => {
    setDownloading(id);
    try {
      openUrl(await download(id));
    } catch (error) {
      notify({ type: 'error', content: describeError(error) });
    } finally {
      setDownloading(null);
    }
  };

  const columns: DataTableColumn<Export>[] = [
    {
      id: 'created',
      header: 'Created',
      cell: (e) => <span className="text-muted-foreground">{formatDate(e.createdAt)}</span>,
      className: 'whitespace-nowrap',
    },
    {
      id: 'format',
      header: 'Format',
      cell: (e) => <Badge variant="neutral">{e.format === 'csv' ? 'CSV' : 'MODS zip'}</Badge>,
    },
    {
      id: 'selection',
      header: 'Works',
      cell: (e) => describeSelection(e.selection, collections.data ?? []),
      className: 'whitespace-normal',
    },
    { id: 'status', header: 'Status', cell: (e) => <ExportStatus item={e} /> },
    {
      id: 'file',
      header: 'File',
      cell: (e) =>
        e.status === 'completed' ? (
          <div className="grid justify-items-start gap-0.5">
            <Button
              variant="link"
              className="max-w-80 font-medium text-foreground"
              disabled={downloading === e.id}
              aria-label={`Download ${e.fileName ?? 'export'}`}
              onClick={() => void fetchFile(e.id)}
            >
              <DownloadIcon aria-hidden="true" />
              <span className="truncate">{e.fileName}</span>
            </Button>
            <span className="text-[13px] text-muted-foreground">
              {formatBytes(e.size)} · {e.workCount} work{e.workCount === 1 ? '' : 's'}
            </span>
          </div>
        ) : e.status === 'running' || e.status === 'queued' ? (
          <Progress
            value={e.workCount > 0 ? (e.processedCount / e.workCount) * 100 : null}
            aria-label="Export progress"
            className="w-40"
          />
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    },
    { id: 'by', header: 'By', cell: (e) => e.createdBy ?? '—' },
  ];

  return (
    <div className="grid gap-6">
      <PageHeader
        title="Exports"
        description="Download works’ metadata as a spreadsheet to edit and import again, or as MODS XML."
      />
      <SectionCard title="New export">
        <form
          className="grid gap-5"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <RadioCards label="Format" options={FORMATS} value={format} onValueChange={setFormat} />
          <div className="grid items-start gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
            <FormField label="Keywords" optional description="As in the works search.">
              {(control) => (
                <InputGroup>
                  <InputGroupAddon>
                    <SearchIcon aria-hidden="true" />
                  </InputGroupAddon>
                  <InputGroupInput
                    {...control}
                    type="search"
                    value={q}
                    placeholder="All works"
                    onChange={(event) => {
                      setQ(event.target.value);
                    }}
                  />
                </InputGroup>
              )}
            </FormField>
            <FormField label="Collection" optional>
              {(control) => (
                <Select
                  {...control}
                  value={collectionId}
                  onValueChange={setCollectionId}
                  options={[
                    { value: ANY, label: 'Any collection' },
                    ...(collections.data ?? []).map((c) => ({ value: c.id, label: c.title })),
                  ]}
                />
              )}
            </FormField>
            <Button type="submit" disabled={create.isPending} className="md:mt-6.5">
              <FileDownIcon aria-hidden="true" />
              Export
            </Button>
          </div>
          {create.isError && (
            <ProblemAlert error={create.error} header="The export could not start" />
          )}
        </form>
      </SectionCard>
      <SectionCard title="Recent exports" flush>
        <DataTable
          label="Recent exports"
          columns={columns}
          items={list.data?.items}
          getRowId={(e) => e.id}
          loading={list.isPending}
          loadingText="Loading exports"
          error={list.isError ? list.error : undefined}
          onRetry={() => void list.refetch()}
          empty={
            <EmptyState
              icon={FileDownIcon}
              title="No exports yet"
              description="Exports you or your colleagues start appear here, ready to download."
            />
          }
          pagination={{ pages, nextCursor: list.data?.nextCursor }}
          className="rounded-none border-0 shadow-none"
        />
      </SectionCard>
    </div>
  );
}
