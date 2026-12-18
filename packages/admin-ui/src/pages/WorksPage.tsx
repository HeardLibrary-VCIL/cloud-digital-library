import {
  ChevronRightIcon,
  FileDownIcon,
  LayoutGridIcon,
  LibraryIcon,
  ListFilterIcon,
  PlusIcon,
  SearchIcon,
  TableIcon,
  XIcon,
} from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import type { Work, WorkSummary } from '../api/client.js';
import { useAllCollections, useWorkList, type WorkFacetFilters } from '../api/queries.js';
import { useWorkDetails } from '../api/work-list-queries.js';
import { useBreadcrumbs, useCan } from '../app/context.js';
import { BulkActions } from '../components/BulkActions.js';
import { ButtonLink, TextLink } from '../components/ButtonLink.js';
import { useCursorPages, type CursorPages } from '../components/cursor-pages.js';
import { CursorPager, DataTable, type DataTableColumn } from '../components/DataTable.js';
import { EmptyState } from '../components/EmptyState.js';
import { formatDate, VisibilityLabel, WORK_TYPE_OPTIONS } from '../components/labels.js';
import { PageHeader } from '../components/PageHeader.js';
import { ProblemAlert } from '../components/ProblemAlert.js';
import { StatusBadge } from '../components/StatusBadge.js';
import { Thumbnail } from '../components/Thumbnail.js';
import {
  FacetPanel,
  facetFiltersOf,
  hasFacetFilters,
  selectedLabels,
  withFacetFilters,
} from './works/facets.js';
import { useIsMobile, useMediaQuery } from '@/hooks/use-mobile';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

/** Waits until typing pauses before searching. */
function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebounced(value);
    }, ms);
    return () => {
      clearTimeout(timer);
    };
  }, [value, ms]);
  return debounced;
}

type View = 'table' | 'grid';

/** The years of a record's dates: `1898`, `1898–1905`, `1898–` (open end) or nothing. */
export function formatYears(work: Pick<Work, 'yearStart' | 'yearEnd'> | undefined): string {
  if (work === undefined) return '';
  const { yearStart: start, yearEnd: end } = work;
  if (start === null && end === null) return '';
  if (start === end) return String(start);
  return `${start === null ? '' : String(start)}–${end === null ? '' : String(end)}`;
}

function workTypeLabel(value: WorkSummary['workType']): string {
  return WORK_TYPE_OPTIONS.find((o) => o.value === value)?.label ?? value;
}

/** Visibility, plus "Not published" while the work is kept out of the public API. */
function Availability({ work }: { work: WorkSummary }) {
  return (
    <div className="flex flex-col items-start gap-1">
      <VisibilityLabel value={work.visibility} />
      {!work.published && (
        <StatusBadge tone="neutral" appearance="pill" icon={null}>
          Not published
        </StatusBadge>
      )}
    </div>
  );
}

/** Where "Export" goes: the exports form takes a query and one collection, not every facet. */
function exportLink(q: string, filters: WorkFacetFilters): { to: string; label: string } {
  const collections = filters.collection ?? [];
  const exact =
    collections.length <= 1 &&
    !hasFacetFilters({ ...filters, collection: undefined }) &&
    (q !== '' || collections.length === 1);
  const query = new URLSearchParams();
  if (q !== '') query.set('q', q);
  const [collection] = collections;
  if (collection !== undefined && collections.length === 1) query.set('collection', collection);
  const search = query.toString();
  return {
    to: search === '' ? '/exports' : `/exports?${search}`,
    label: exact ? 'Export results' : 'Export',
  };
}

/**
 * Works list with keyword search (titles, names, subjects, notes, accession-number prefixes),
 * facet filters with counts, thumbnails and a table or grid view; a list on phones. The query,
 * the filters and `?view=grid` are in the URL.
 */
export function WorksPage() {
  useBreadcrumbs([{ text: 'Works', href: '/works' }]);
  const [params, setParams] = useSearchParams();
  const urlQ = params.get('q') ?? '';
  const view: View = params.get('view') === 'grid' ? 'grid' : 'table';
  const [text, setText] = useState(urlQ);
  const q = useDebounced(text.trim(), 300);
  const pages = useCursorPages();
  const canEdit = useCan('editor');
  const mobile = useIsMobile();
  // Below Tailwind's lg the Filters panel opens in a sheet, leaving the width to the list.
  const narrow = useMediaQuery('(max-width: 1023px)');
  const filtersKey = facetParamsKey(params);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- recomputed when the filters change
  const filters = useMemo(() => facetFiltersOf(params), [filtersKey]);
  const filtered = hasFacetFilters(filters);
  const works = useWorkList({ q, cursor: pages.cursor, facets: true, ...filters });
  const items = works.data?.items;
  const facets = works.data?.facets;
  const collections = useAllCollections((filters.collection?.length ?? 0) > 0);
  const collectionNames = useMemo(
    () => new Map((collections.data ?? []).map((c) => [c.id, c.title])),
    [collections.data],
  );
  const details = useWorkDetails(items?.map((w) => w.id) ?? []);
  // Works ticked in the table, for the bulk actions; only those on the current page count.
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const selected = (items ?? []).filter((w) => ticked.has(w.id)).map((w) => w.id);
  const selection: Selection | undefined =
    canEdit && items !== undefined
      ? {
          selected: new Set(selected),
          all: items.length > 0 && selected.length === items.length,
          set: (ids, on) => {
            setTicked((current) => {
              const next = new Set(current);
              for (const id of ids) {
                if (on) next.add(id);
                else next.delete(id);
              }
              return next;
            });
          },
        }
      : undefined;

  // A search from the sidebar changes `?q=` while the list is open.
  const [seenQ, setSeenQ] = useState(urlQ);
  if (urlQ !== seenQ) {
    setSeenQ(urlQ);
    if (urlQ !== q) setText(urlQ);
  }

  useEffect(() => {
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (q === '') next.delete('q');
        else next.set('q', q);
        return next;
      },
      { replace: true },
    );
    // A new query starts again at the first page.
    pages.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  // New filters start again at the first page.
  const [seenFilters, setSeenFilters] = useState(filtersKey);
  if (filtersKey !== seenFilters) {
    setSeenFilters(filtersKey);
    pages.reset();
  }
  const setFilters = (next: WorkFacetFilters) => {
    setParams((current) => withFacetFilters(current, next));
  };

  const setView = (next: View) => {
    setParams(
      (current) => {
        const updated = new URLSearchParams(current);
        if (next === 'table') updated.delete('view');
        else updated.set('view', next);
        return updated;
      },
      { replace: true },
    );
  };

  const loading = works.isPending || (works.isFetching && works.isPlaceholderData);
  const error = works.isError ? works.error : undefined;
  const retry = () => void works.refetch();
  const empty =
    q === '' && !filtered ? (
      <EmptyState
        icon={LibraryIcon}
        title="No works yet"
        description="Create a work to start cataloguing, or add many at once with a batch."
      />
    ) : (
      <EmptyState
        icon={SearchIcon}
        title="No matching works"
        description={
          filtered
            ? 'No work matches every filter. Clear some, or try other keywords.'
            : 'Try other keywords, or the start of an accession number.'
        }
        action={
          <Button
            variant="outline"
            onClick={() => {
              setText('');
              setFilters({});
            }}
          >
            Show all works
          </Button>
        }
      />
    );
  const pagination = { pages, nextCursor: works.data?.nextCursor };
  const exporting = exportLink(q, filters);
  const filteredBy = selectedLabels(filters, facets, collectionNames);
  // Hidden only once a list arrives without counts (an Admin API older than the facets).
  const withFacets = works.isPending || facets !== undefined;
  const panel = (
    <FacetPanel
      facets={facets}
      filters={filters}
      onChange={setFilters}
      collectionNames={collectionNames}
    />
  );

  return (
    <div className="grid gap-6">
      <PageHeader
        title="Works"
        description="Search titles, names, subjects and notes, or type the start of an accession number."
        actions={
          <>
            <ButtonLink to={exporting.to}>
              <FileDownIcon aria-hidden="true" />
              {exporting.label}
            </ButtonLink>
            {canEdit && (
              <ButtonLink to="/works/new" variant="default">
                <PlusIcon aria-hidden="true" />
                Create work
              </ButtonLink>
            )}
          </>
        }
      />
      <div
        className={cn(
          'grid items-start gap-6',
          withFacets && !narrow && 'grid-cols-[13rem_minmax(0,1fr)]',
        )}
      >
        {withFacets && !narrow && panel}
        <div className="grid min-w-0 gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <InputGroup className="w-full sm:w-[420px]">
              <InputGroupAddon>
                <SearchIcon aria-hidden="true" />
              </InputGroupAddon>
              <InputGroupInput
                type="search"
                aria-label="Search works"
                placeholder="Search works"
                value={text}
                onChange={(event) => {
                  setText(event.target.value);
                }}
                className="[&::-webkit-search-cancel-button]:hidden"
              />
              {text !== '' && (
                <InputGroupAddon align="inline-end">
                  <InputGroupButton
                    size="icon-xs"
                    aria-label="Clear search"
                    onClick={() => {
                      setText('');
                    }}
                  >
                    <XIcon aria-hidden="true" />
                  </InputGroupButton>
                </InputGroupAddon>
              )}
            </InputGroup>
            {withFacets && narrow && (
              <Sheet>
                <SheetTrigger render={<Button variant="outline" />}>
                  <ListFilterIcon aria-hidden="true" />
                  Filters
                  {filtered && (
                    <>
                      {' '}
                      <span className="text-muted-foreground">({filteredBy.length})</span>
                    </>
                  )}
                </SheetTrigger>
                <SheetContent side="left" className="overflow-y-auto">
                  <SheetHeader>
                    <SheetTitle>Filter works</SheetTitle>
                  </SheetHeader>
                  <div className="px-4 pb-6">{panel}</div>
                </SheetContent>
              </Sheet>
            )}
            <ResultCount
              count={items?.length}
              total={works.data?.total}
              pages={pages}
              more={works.data?.nextCursor !== null && works.data?.nextCursor !== undefined}
              searching={q !== '' || filtered}
              filteredBy={filteredBy}
            />
            {!mobile && <ViewSwitch view={view} onChange={setView} />}
          </div>
          {mobile ? (
            <WorkCards
              layout="list"
              items={items}
              details={details}
              loading={loading}
              error={error}
              onRetry={retry}
              empty={empty}
              pagination={pagination}
            />
          ) : view === 'grid' ? (
            <WorkCards
              layout="grid"
              items={items}
              details={details}
              loading={loading}
              error={error}
              onRetry={retry}
              empty={empty}
              pagination={pagination}
            />
          ) : (
            <DataTable<WorkSummary>
              label="Works"
              columns={tableColumns(details, items ?? [], selection)}
              {...(selected.length > 0
                ? {
                    toolbar: (
                      <BulkActions
                        selection={{ workIds: selected }}
                        label={`${selected.length.toLocaleString('en-US')} selected`}
                        onClear={() => {
                          setTicked(new Set());
                        }}
                        onDone={() => {
                          setTicked(new Set());
                        }}
                      />
                    ),
                  }
                : {})}
              items={items}
              getRowId={(work) => work.id}
              loading={loading}
              loadingText="Loading works"
              error={error}
              onRetry={retry}
              empty={empty}
              pagination={pagination}
            />
          )}
        </div>
      </div>
    </div>
  );
}

/** The facet part of the URL, as a stable key. */
function facetParamsKey(params: URLSearchParams): string {
  return withFacetFilters(new URLSearchParams(), facetFiltersOf(params)).toString();
}

/**
 * How many works match: the total the facet counts come with, or else what the page shows (only
 * a lone page has a total then); and the filters that narrow them.
 */
function ResultCount(props: {
  count: number | undefined;
  total: number | undefined;
  pages: CursorPages;
  more: boolean;
  searching: boolean;
  filteredBy: readonly string[];
}) {
  // An empty page says so itself.
  if (props.count === undefined || (props.count === 0 && props.pages.currentPageIndex === 1)) {
    return null;
  }
  const page = props.pages.currentPageIndex;
  const plural = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'work' : 'works'}`;
  const works = plural(props.count);
  const filteredBy =
    props.filteredBy.length > 0 ? ` · filtered by ${props.filteredBy.join(', ')}` : '';
  let text: ReactNode;
  if (props.total !== undefined) {
    text = (
      <>
        <b className="font-semibold text-foreground">{plural(props.total)}</b>
        {props.searching && (props.total === 1 ? ' matches' : ' match')}
        {page > 1 && ` · page ${String(page)}`}
        {filteredBy}
      </>
    );
  } else if (page === 1 && !props.more) {
    text = props.searching ? (
      <>
        <b className="font-semibold text-foreground">{works}</b>{' '}
        {props.count === 1 ? 'matches' : 'match'}
      </>
    ) : (
      <b className="font-semibold text-foreground">{works}</b>
    );
  } else {
    text = (
      <>
        <b className="font-semibold text-foreground">{works}</b> on page {page}
        {props.more && ' · more follow'}
      </>
    );
  }
  return (
    <p role="status" className="text-sm text-muted-foreground">
      {text}
    </p>
  );
}

function ViewSwitch({ view, onChange }: { view: View; onChange: (view: View) => void }) {
  const option = (value: View, label: string, Icon: typeof TableIcon) => (
    <Button
      variant="ghost"
      size="sm"
      aria-pressed={view === value}
      onClick={() => {
        onChange(value);
      }}
      className={cn(
        'h-7 rounded-[calc(var(--radius)-2px)] px-2.5 text-muted-foreground',
        view === value && 'bg-card text-foreground shadow-xs hover:bg-card',
      )}
    >
      <Icon aria-hidden="true" />
      {label}
    </Button>
  );
  return (
    <div
      role="group"
      aria-label="View"
      className="ml-auto flex gap-0.5 rounded-md bg-secondary p-0.5 ring-1 ring-border"
    >
      {option('table', 'Table', TableIcon)}
      {option('grid', 'Grid', LayoutGridIcon)}
    </div>
  );
}

function TitleCell({ work, detail }: { work: WorkSummary; detail: Work | undefined }) {
  const years = formatYears(detail);
  return (
    <div className="min-w-0 max-w-[360px] whitespace-normal">
      <TextLink to={`/works/${work.id}`}>{work.title ?? '(untitled)'}</TextLink>
      {years !== '' && <p className="text-[13px] text-muted-foreground">{years}</p>}
    </div>
  );
}

/** The table's ticked works (editors only): the page's, all of them, and how to change them. */
interface Selection {
  readonly selected: ReadonlySet<string>;
  readonly all: boolean;
  readonly set: (ids: readonly string[], on: boolean) => void;
}

function selectColumn(
  items: readonly WorkSummary[],
  selection: Selection,
): DataTableColumn<WorkSummary> {
  const some = selection.selected.size > 0 && !selection.all;
  return {
    id: 'select',
    header: (
      <Checkbox
        aria-label="Select every work on this page"
        checked={selection.all}
        indeterminate={some}
        disabled={items.length === 0}
        onCheckedChange={(on) => {
          selection.set(
            items.map((w) => w.id),
            on,
          );
        }}
      />
    ),
    cell: (work) => (
      <Checkbox
        aria-label={`Select ${work.title ?? work.accessionNumber}`}
        checked={selection.selected.has(work.id)}
        onCheckedChange={(on) => {
          selection.set([work.id], on);
        }}
      />
    ),
    className: 'w-10',
  };
}

function tableColumns(
  details: ReadonlyMap<string, Work>,
  items: readonly WorkSummary[],
  selection: Selection | undefined,
): DataTableColumn<WorkSummary>[] {
  return [
    ...(selection !== undefined ? [selectColumn(items, selection)] : []),
    {
      id: 'image',
      header: <span className="sr-only">Image</span>,
      cell: (work) => <Thumbnail fileSetId={details.get(work.id)?.representativeFileSetId} />,
      className: 'w-14',
    },
    {
      id: 'title',
      header: 'Title',
      cell: (work) => <TitleCell work={work} detail={details.get(work.id)} />,
    },
    {
      id: 'accession',
      header: 'Accession number',
      cell: (work) => (
        <span className="font-mono text-[13px] text-muted-foreground">{work.accessionNumber}</span>
      ),
    },
    { id: 'type', header: 'Type', cell: (work) => workTypeLabel(work.workType) },
    {
      id: 'visibility',
      header: 'Visibility',
      cell: (work) => <Availability work={work} />,
    },
    {
      id: 'updated',
      header: 'Updated',
      cell: (work) => (
        <span className="text-[13px] whitespace-nowrap text-muted-foreground tabular-nums">
          {formatDate(work.updatedAt)}
        </span>
      ),
      className: 'text-right',
    },
  ];
}

/**
 * Works as cards: `grid` (large thumbnails, for picture collections) or `list` (phones). The
 * whole card is the link to the work; the states match <DataTable>'s.
 */
function WorkCards(props: {
  layout: 'grid' | 'list';
  items: readonly WorkSummary[] | undefined;
  details: ReadonlyMap<string, Work>;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  empty: ReactNode;
  pagination: { pages: CursorPages; nextCursor: string | null | undefined };
}) {
  const rows = props.items ?? [];
  const failed = props.error !== undefined && props.error !== null;
  const grid = props.layout === 'grid';
  let body: ReactNode;
  if (props.loading && rows.length === 0) {
    body = grid ? (
      <div className="grid grid-cols-2 gap-4 p-4 lg:grid-cols-4 xl:grid-cols-5">
        {[0, 1, 2, 3, 4].map((key) => (
          <Skeleton key={key} className="aspect-[4/3] w-full rounded-lg" />
        ))}
      </div>
    ) : (
      <div className="grid gap-3 p-4">
        {[0, 1, 2].map((key) => (
          <div key={key} className="flex items-center gap-3">
            <Skeleton className="size-14" />
            <div className="grid flex-1 gap-1.5">
              <Skeleton className="h-3.5 w-2/3" />
              <Skeleton className="h-3 w-1/3" />
            </div>
          </div>
        ))}
      </div>
    );
  } else if (rows.length === 0 && !failed) {
    body = props.empty;
  } else if (rows.length > 0) {
    body = grid ? (
      <ul className="grid grid-cols-2 gap-4 p-4 lg:grid-cols-4 xl:grid-cols-5">
        {rows.map((work) => (
          <GridCard key={work.id} work={work} detail={props.details.get(work.id)} />
        ))}
      </ul>
    ) : (
      <ul className="divide-y">
        {rows.map((work) => (
          <ListRow key={work.id} work={work} detail={props.details.get(work.id)} />
        ))}
      </ul>
    );
  }
  return (
    <section
      aria-label="Works"
      aria-busy={props.loading || undefined}
      className="overflow-hidden rounded-xl border bg-card shadow-xs"
    >
      {failed && (
        <div className="p-4">
          <ProblemAlert error={props.error} onRetry={props.onRetry} />
        </div>
      )}
      {props.loading && (
        <span role="status" className="sr-only">
          Loading works
        </span>
      )}
      {body}
      <CursorPager
        pages={props.pagination.pages}
        nextCursor={props.pagination.nextCursor}
        className="border-t"
      />
    </section>
  );
}

function GridCard({ work, detail }: { work: WorkSummary; detail: Work | undefined }) {
  const years = formatYears(detail);
  return (
    <li className="relative overflow-hidden rounded-lg bg-card ring-1 ring-border focus-within:ring-3 focus-within:ring-ring/50">
      <Thumbnail
        fileSetId={detail?.representativeFileSetId}
        size={400}
        className="aspect-[4/3] h-auto w-full rounded-none ring-0"
      />
      <div className="grid gap-1.5 p-3">
        <TextLink
          to={`/works/${work.id}`}
          className="line-clamp-2 text-sm leading-snug after:absolute after:inset-0 focus-visible:ring-0"
        >
          {work.title ?? '(untitled)'}
        </TextLink>
        <p className="truncate text-xs text-muted-foreground">
          <span className="font-mono">{work.accessionNumber}</span>
          {years !== '' && ` · ${years}`}
        </p>
        <Availability work={work} />
      </div>
    </li>
  );
}

function ListRow({ work, detail }: { work: WorkSummary; detail: Work | undefined }) {
  const years = formatYears(detail);
  return (
    <li className="relative flex items-center gap-3 px-4 py-2.5 focus-within:bg-secondary">
      <Thumbnail fileSetId={detail?.representativeFileSetId} className="size-14" />
      <div className="min-w-0 flex-1">
        <TextLink
          to={`/works/${work.id}`}
          className="block truncate text-[15px] after:absolute after:inset-0 focus-visible:ring-0"
        >
          {work.title ?? '(untitled)'}
        </TextLink>
        <p className="truncate text-[13px] text-muted-foreground">
          <span className="font-mono text-[12px]">{work.accessionNumber}</span>
          {years !== '' && ` · ${years}`}
        </p>
        <div className="mt-1">
          <VisibilityLabel value={work.visibility} />
        </div>
      </div>
      <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
    </li>
  );
}
