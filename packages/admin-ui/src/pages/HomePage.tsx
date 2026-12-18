import {
  ArrowRightIcon,
  FileDownIcon,
  FileUpIcon,
  FolderIcon,
  GlobeIcon,
  ImageIcon,
  LibraryIcon,
  PlusIcon,
  SparklesIcon,
  UploadIcon,
  type LucideIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';
import {
  useDashboard,
  type Dashboard,
  type DashboardBatch,
  type DashboardCollection,
  type DashboardWork,
} from '../api/dashboard-queries.js';
import { useMe } from '../api/queries.js';
import { useBrand, useBreadcrumbs, useCan, useServices } from '../app/context.js';
import { ButtonLink, TextLink } from '../components/ButtonLink.js';
import { EmptyState } from '../components/EmptyState.js';
import { batchStatusText } from '../components/job-labels.js';
import { formatDate, VisibilityLabel } from '../components/labels.js';
import { PageHeader, SectionTitle } from '../components/PageHeader.js';
import { ProblemAlert } from '../components/ProblemAlert.js';
import { StatusBadge, type StatusTone } from '../components/StatusBadge.js';
import { Thumbnail } from '../components/Thumbnail.js';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

function greeting(now: Date): string {
  const hour = now.getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;
}

/** `/`: what staff need first: counts, what waits on them, the latest edits, collections. */
export function HomePage() {
  useBreadcrumbs([{ text: 'Home', href: '/' }]);
  const { config } = useServices();
  const brand = useBrand();
  const me = useMe();
  const dashboard = useDashboard();
  const canEdit = useCan('editor');
  const now = new Date();

  return (
    <div className="grid gap-6">
      <PageHeader
        eyebrow={now.toLocaleDateString('en-US', {
          weekday: 'long',
          month: 'long',
          day: 'numeric',
        })}
        title={`${greeting(now)}${me.data ? `, ${me.data.username}` : ''}`}
        description={`${brand.name} · ${config.stage} stage`}
      />
      <div className="flex flex-wrap gap-2">
        {canEdit && (
          <>
            <ButtonLink to="/works/new" variant="default">
              <PlusIcon aria-hidden="true" />
              Create work
            </ButtonLink>
            <ButtonLink to="/batches">
              <UploadIcon aria-hidden="true" />
              New batch
            </ButtonLink>
          </>
        )}
        <ButtonLink to="/exports">
          <FileDownIcon aria-hidden="true" />
          Export metadata
        </ButtonLink>
        {canEdit && (
          <ButtonLink to="/imports">
            <FileUpIcon aria-hidden="true" />
            Import edited sheet
          </ButtonLink>
        )}
      </div>
      {dashboard.isError ? (
        <ProblemAlert
          error={dashboard.error}
          header="The summary could not be loaded"
          onRetry={() => void dashboard.refetch()}
        />
      ) : (
        <DashboardBody data={dashboard.data} canEdit={canEdit} />
      )}
    </div>
  );
}

function DashboardBody({ data, canEdit }: { data: Dashboard | undefined; canEdit: boolean }) {
  const works = data?.works;
  const collections = data?.collections;
  return (
    <>
      <section aria-label="Counts" className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat
          label="Works"
          icon={LibraryIcon}
          value={works?.total}
          detail={
            works &&
            [
              works.public > 0 && `${works.public.toLocaleString('en-US')} public`,
              works.institution > 0 && `${works.institution.toLocaleString('en-US')} institution`,
              works.private > 0 && `${works.private.toLocaleString('en-US')} private`,
            ]
              .filter(Boolean)
              .join(' · ')
          }
        />
        <Stat
          label="Published"
          icon={GlobeIcon}
          value={works?.published}
          detail="Visible in the public API"
        />
        <Stat
          label="Collections"
          icon={FolderIcon}
          value={collections?.total}
          detail={
            collections &&
            (collections.total === collections.published
              ? 'All published'
              : `${plural(collections.total - collections.published, 'draft')} not published`)
          }
        />
        <Stat
          label="Files"
          icon={ImageIcon}
          value={data?.fileSets.total}
          detail={
            data &&
            (data.fileSets.total === data.fileSets.withImage
              ? data.fileSets.total === 0
                ? 'Added by batches'
                : 'Pyramids built for all'
              : `${plural(data.fileSets.withImage, 'image pyramid')} built`)
          }
        />
      </section>
      <div className="grid gap-6 lg:grid-cols-[1.25fr_1fr]">
        <div className="grid content-start gap-6">
          <Attention data={data} />
          <RecentWorks works={data?.recentWorks} />
        </div>
        <RecentCollections collections={data?.recentCollections} canEdit={canEdit} />
      </div>
    </>
  );
}

function Stat(props: {
  label: string;
  icon: LucideIcon;
  value: number | undefined;
  detail: ReactNode;
}) {
  return (
    <div className="rounded-xl border bg-card p-4 shadow-xs">
      <div className="flex items-center justify-between text-[13px] text-muted-foreground">
        <span>{props.label}</span>
        <props.icon aria-hidden="true" className="size-4" />
      </div>
      {props.value === undefined ? (
        <Skeleton className="mt-3 h-8 w-16" />
      ) : (
        <p className="mt-2 font-heading text-3xl font-semibold tracking-tight text-foreground">
          {props.value.toLocaleString('en-US')}
        </p>
      )}
      <p className="mt-1 min-h-5 text-[13px] text-muted-foreground">{props.detail}</p>
    </div>
  );
}

function Panel(props: {
  title: string;
  description?: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      aria-label={props.title}
      className={cn('overflow-hidden rounded-xl border bg-card shadow-xs', props.className)}
    >
      <header className="flex flex-wrap items-start justify-between gap-3 border-b px-5 pt-4 pb-3.5">
        <SectionTitle
          {...(props.description !== undefined ? { description: props.description } : {})}
        >
          {props.title}
        </SectionTitle>
        {props.action}
      </header>
      {props.children}
    </section>
  );
}

function ListSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="grid gap-3 px-5 py-4">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="flex items-center gap-3">
          <Skeleton className="size-10" />
          <div className="grid flex-1 gap-1.5">
            <Skeleton className="h-3.5 w-2/3" />
            <Skeleton className="h-3 w-1/3" />
          </div>
        </div>
      ))}
    </div>
  );
}

interface AttentionItem {
  readonly key: string;
  readonly badge: ReactNode;
  readonly title: string;
  readonly detail: string;
  readonly href: string;
  readonly action: string;
}

const BATCH_TONE: Partial<Record<DashboardBatch['status'], StatusTone>> = {
  invalid: 'error',
  failed: 'error',
  valid: 'success',
  completed_with_errors: 'warning',
};

function batchDetail(batch: DashboardBatch): string {
  switch (batch.status) {
    case 'invalid':
      return `${plural(batch.errorCount, 'row')} of ${batch.rowCount.toLocaleString('en-US')} with errors · fix the sheet and validate again`;
    case 'valid':
      return `${plural(batch.rowCount, 'row')} ready · waiting for approval`;
    case 'completed_with_errors':
      return `${plural(batch.errorCount, 'file')} failed of ${batch.rowCount.toLocaleString('en-US')}`;
    default:
      return 'Processing stopped; see the batch for details';
  }
}

function attentionItems(data: Dashboard): AttentionItem[] {
  return [
    ...data.attention.batches.map((batch) => ({
      key: `batch-${batch.id}`,
      badge: (
        <StatusBadge tone={BATCH_TONE[batch.status] ?? 'neutral'} appearance="pill" icon={null}>
          {batchStatusText(batch.status)}
        </StatusBadge>
      ),
      title: batch.label ?? 'Untitled batch',
      detail: batchDetail(batch),
      href: `/batches/${batch.id}`,
      action: 'Review',
    })),
    ...data.attention.unpublishedCollections.map((collection) => ({
      key: `collection-${collection.id}`,
      badge: (
        <StatusBadge tone="warning" appearance="pill" icon={null}>
          Draft
        </StatusBadge>
      ),
      title: collection.title,
      detail: `Collection not published · ${plural(collection.workCount, 'work')}`,
      href: `/collections/${collection.id}`,
      action: 'Open',
    })),
    ...data.attention.unpublishedWorks.slice(0, 3).map((work) => ({
      key: `work-${work.id}`,
      badge: <VisibilityLabel value={work.visibility} />,
      title: work.title ?? work.accessionNumber,
      detail: `${work.accessionNumber} · not published`,
      href: `/works/${work.id}`,
      action: 'Open',
    })),
  ];
}

function Attention({ data }: { data: Dashboard | undefined }) {
  const items = data === undefined ? undefined : attentionItems(data);
  return (
    <Panel title="Needs attention" description="Things waiting on you or your team">
      {items === undefined ? (
        <ListSkeleton />
      ) : items.length === 0 ? (
        <EmptyState
          icon={SparklesIcon}
          title="Nothing needs attention"
          description="No batches wait for a fix or approval, and every collection and work is published."
          className="py-8"
        />
      ) : (
        <ul className="divide-y">
          {items.map((item) => (
            <li key={item.key} className="flex items-center gap-4 px-5 py-3">
              <div className="shrink-0 sm:w-28">{item.badge}</div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-foreground">{item.title}</p>
                <p className="truncate text-[13px] text-muted-foreground">{item.detail}</p>
              </div>
              <ButtonLink to={item.href} size="sm" aria-label={`${item.action} ${item.title}`}>
                {item.action}
                <ArrowRightIcon aria-hidden="true" />
              </ButtonLink>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function RecentWorks({ works }: { works: readonly DashboardWork[] | undefined }) {
  return (
    <Panel
      title="Recently edited"
      action={
        <ButtonLink to="/works" variant="ghost" size="sm">
          All works
          <ArrowRightIcon aria-hidden="true" />
        </ButtonLink>
      }
    >
      {works === undefined ? (
        <ListSkeleton rows={5} />
      ) : works.length === 0 ? (
        <EmptyState
          icon={LibraryIcon}
          title="No works yet"
          description="Create a work, or add many at once with a batch."
          className="py-8"
        />
      ) : (
        <ul>
          {works.map((work) => (
            <li key={work.id} className="flex items-center gap-3 px-5 py-2.5">
              <Thumbnail fileSetId={work.thumbnailFileSetId} />
              <div className="min-w-0 flex-1">
                <TextLink to={`/works/${work.id}`} className="block truncate text-sm">
                  {work.title ?? work.accessionNumber}
                </TextLink>
                <p className="truncate text-[13px] text-muted-foreground">
                  <span className="font-mono text-[12px]">{work.accessionNumber}</span> · v
                  {work.version} · {formatDate(work.updatedAt)}
                </p>
              </div>
              <VisibilityLabel value={work.visibility} />
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function RecentCollections({
  collections,
  canEdit,
}: {
  collections: readonly DashboardCollection[] | undefined;
  canEdit: boolean;
}) {
  return (
    <Panel
      title="Collections"
      className="content-start self-start"
      action={
        canEdit ? (
          <ButtonLink to="/collections/new" size="sm">
            <PlusIcon aria-hidden="true" />
            New collection
          </ButtonLink>
        ) : (
          <ButtonLink to="/collections" variant="ghost" size="sm">
            All collections
            <ArrowRightIcon aria-hidden="true" />
          </ButtonLink>
        )
      }
    >
      {collections === undefined ? (
        <div className="grid grid-cols-2 gap-3 p-4">
          {[0, 1, 2, 3].map((index) => (
            <Skeleton key={index} className="h-36 rounded-lg" />
          ))}
        </div>
      ) : collections.length === 0 ? (
        <EmptyState
          icon={FolderIcon}
          title="No collections yet"
          description="Collections group works for the public site."
          className="py-8"
        />
      ) : (
        <ul className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2">
          {collections.map((collection) => (
            <li
              key={collection.id}
              className="relative overflow-hidden rounded-lg ring-1 ring-border focus-within:ring-3 focus-within:ring-ring/50"
            >
              <Thumbnail
                fileSetId={collection.thumbnailFileSetId}
                size={400}
                className="h-20 w-full rounded-none ring-0"
              />
              <div className="p-2.5">
                <TextLink
                  to={`/collections/${collection.id}`}
                  className="block truncate text-[13px] font-semibold after:absolute after:inset-0 focus-visible:ring-0"
                >
                  {collection.title}
                </TextLink>
                <p className="text-xs text-muted-foreground">
                  {plural(collection.workCount, 'work')} ·{' '}
                  {collection.published ? 'Published' : 'Draft'}
                </p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
