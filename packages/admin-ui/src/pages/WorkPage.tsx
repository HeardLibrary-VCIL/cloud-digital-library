import { Trash2Icon } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { useDeleteWork, useFileSets, useWork, useWorkCollections } from '../api/queries.js';
import { useBreadcrumbs, useCan, useNotify } from '../app/context.js';
import { ConfirmDelete } from '../components/ConfirmDelete.js';
import { formatDate, VisibilityLabel } from '../components/labels.js';
import { PageHeader } from '../components/PageHeader.js';
import { ProblemAlert } from '../components/ProblemAlert.js';
import { StatusBadge } from '../components/StatusBadge.js';
import { AboutTab } from './work/AboutTab.js';
import { CollectionsTab } from './work/CollectionsTab.js';
import { HistoryTab } from './work/HistoryTab.js';
import { StructureTab } from './work/StructureTab.js';
import { ViewerTab } from './work/ViewerTab.js';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

const TABS = ['about', 'structure', 'viewer', 'collections', 'history'] as const;
type TabId = (typeof TABS)[number];

/** Title of a work for headings: its primary title with its non-sort prefix, else `fallback`. */
function titleOf(
  mods: { titleInfo: { type?: string; nonSort?: string; title: string }[] },
  fallback: string,
) {
  const primary = mods.titleInfo.find((t) => t.type === undefined);
  if (primary === undefined) return fallback;
  const prefix = primary.nonSort?.trim() ?? '';
  // "L’" and "L'" run on into the title; "The" takes a space.
  return prefix === ''
    ? primary.title
    : `${prefix}${/['’]$/.test(prefix) ? '' : ' '}${primary.title}`;
}

/** A tab with an item count beside its name (the count is not part of the tab's name). */
function Tab({ value, label, count }: { value: TabId; label: string; count?: number }) {
  return (
    <TabsTrigger
      value={value}
      className="h-auto flex-none rounded-none px-3 pt-1 pb-2.5 text-muted-foreground after:bg-primary group-data-horizontal/tabs:after:bottom-[-1px] data-active:text-foreground"
    >
      {label}
      {count !== undefined && (
        <span
          aria-hidden="true"
          className="rounded-full bg-secondary px-1.5 text-xs font-normal text-muted-foreground tabular-nums"
        >
          {count}
        </span>
      )}
    </TabsTrigger>
  );
}

/** The work editor: About (profile-driven MODS), Structure, Viewer, Collections, History. */
export function WorkPage() {
  const { id = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const query = useWork(id);
  const fileSets = useFileSets(id);
  const collections = useWorkCollections(id);
  const remove = useDeleteWork(id);
  const canDelete = useCan('admin');
  const navigate = useNavigate();
  const notify = useNotify();
  const [confirming, setConfirming] = useState(false);
  const tab: TabId = TABS.find((t) => t === params.get('tab')) ?? 'about';

  const work = query.data?.work;
  const title = work ? titleOf(work.mods, work.accessionNumber) : 'Work';
  useBreadcrumbs([
    { text: 'Works', href: '/works' },
    { text: title, href: `/works/${id}` },
  ]);

  if (query.isPending) {
    return (
      <div role="status" aria-label="Loading the work" className="grid gap-5">
        <Skeleton className="h-9 w-80 max-w-full" />
        <Skeleton className="h-5 w-96 max-w-full" />
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-72 w-full rounded-xl" />
      </div>
    );
  }
  if (query.isError || work === undefined) {
    return (
      <ProblemAlert
        error={query.error}
        header="The work could not be loaded"
        onRetry={() => void query.refetch()}
      />
    );
  }
  const etag = query.data.etag;
  const reload = () => void query.refetch();
  const accessFiles = fileSets.data?.filter((f) => f.role === 'A').length;

  const panels: Record<TabId, ReactNode> = {
    about: (
      <AboutTab
        key={`${work.id}:${String(work.version)}`}
        work={work}
        etag={etag}
        onReload={reload}
      />
    ),
    structure: <StructureTab workId={id} etag={etag} onReload={reload} />,
    viewer: <ViewerTab workId={id} />,
    collections: <CollectionsTab workId={id} />,
    history: <HistoryTab workId={id} />,
  };

  return (
    <div className="grid grid-cols-1 gap-5">
      <PageHeader
        title={title}
        meta={[
          <span key="accession" className="font-mono text-[13px]">
            {work.accessionNumber}
          </span>,
          <VisibilityLabel key="visibility" value={work.visibility} />,
          work.published ? (
            <StatusBadge key="published" tone="success" appearance="pill">
              Published
            </StatusBadge>
          ) : (
            <StatusBadge key="published" tone="warning" appearance="pill">
              Not published
            </StatusBadge>
          ),
          `Version ${String(work.version)}`,
          `Updated ${formatDate(work.updatedAt)}`,
        ]}
        {...(canDelete
          ? {
              actions: (
                <Button
                  variant="destructive-outline"
                  size="sm"
                  onClick={() => {
                    setConfirming(true);
                  }}
                >
                  <Trash2Icon aria-hidden="true" />
                  Delete
                </Button>
              ),
            }
          : {})}
      />
      <Tabs
        value={tab}
        onValueChange={(value) => {
          setParams(value === 'about' ? {} : { tab: String(value) });
        }}
        className="min-w-0 gap-5"
      >
        <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
          <TabsList
            variant="line"
            aria-label="Work sections"
            className="h-auto! w-full min-w-max justify-start gap-1 rounded-none border-b p-0"
          >
            <Tab value="about" label="About" />
            <Tab
              value="structure"
              label="Structure"
              {...(accessFiles !== undefined ? { count: accessFiles } : {})}
            />
            <Tab value="viewer" label="Viewer" />
            <Tab
              value="collections"
              label="Collections"
              {...(collections.data !== undefined ? { count: collections.data.length } : {})}
            />
            <Tab value="history" label="History" count={work.version} />
          </TabsList>
        </div>
        {TABS.map((value) => (
          <TabsContent key={value} value={value}>
            {value === tab && panels[value]}
          </TabsContent>
        ))}
      </Tabs>
      <ConfirmDelete
        visible={confirming}
        title="Delete work"
        busy={remove.isPending}
        onCancel={() => {
          setConfirming(false);
          remove.reset();
        }}
        onConfirm={() => {
          remove.mutate(etag, {
            onSuccess: () => {
              notify({ type: 'success', content: `Deleted ${work.accessionNumber}.` });
              void navigate('/works');
            },
          });
        }}
      >
        <div className="grid gap-3">
          <p>
            Delete <b className="font-semibold text-foreground">{title}</b> ({work.accessionNumber})
            with its file sets and history? This cannot be undone.
          </p>
          {remove.error !== null && <ProblemAlert error={remove.error} />}
        </div>
      </ConfirmDelete>
    </div>
  );
}
