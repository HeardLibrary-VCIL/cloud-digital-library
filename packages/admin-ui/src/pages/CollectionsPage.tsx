import { FolderIcon, PlusIcon } from 'lucide-react';
import type { CollectionSummary } from '../api/client.js';
import { useCollectionList } from '../api/queries.js';
import { useBreadcrumbs, useCan } from '../app/context.js';
import { ButtonLink, TextLink } from '../components/ButtonLink.js';
import { useCursorPages } from '../components/cursor-pages.js';
import { CursorPager } from '../components/DataTable.js';
import { EmptyState } from '../components/EmptyState.js';
import { formatDate, VisibilityLabel } from '../components/labels.js';
import { PageHeader } from '../components/PageHeader.js';
import { ProblemAlert } from '../components/ProblemAlert.js';
import { Thumbnail } from '../components/Thumbnail.js';
import { FeaturedLabel, PublishedLabel } from './collection/parts.js';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

const GRID = 'grid gap-5 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4';

/** `/collections`: a card per collection with its images, publishing state and size. */
export function CollectionsPage() {
  useBreadcrumbs([{ text: 'Collections', href: '/collections' }]);
  const pages = useCursorPages();
  const list = useCollectionList(pages.cursor);
  const canEdit = useCan('editor');
  const loading = list.isPending || (list.isFetching && list.isPlaceholderData);
  const items = list.data?.items;

  return (
    <div className="grid gap-5">
      <PageHeader
        title="Collections"
        description="Curated groups of works for the public site. A work can be in any number of collections."
        actions={
          canEdit ? (
            <ButtonLink to="/collections/new" variant="default">
              <PlusIcon aria-hidden="true" />
              Create collection
            </ButtonLink>
          ) : undefined
        }
      />
      {list.isError ? (
        <ProblemAlert
          error={list.error}
          header="The collections could not be loaded"
          onRetry={() => void list.refetch()}
        />
      ) : loading ? (
        <div className={GRID} aria-busy="true">
          <span role="status" className="sr-only">
            Loading collections
          </span>
          {[0, 1, 2, 3].map((index) => (
            <Skeleton key={index} className="h-72 rounded-xl" />
          ))}
        </div>
      ) : items === undefined || items.length === 0 ? (
        <div className="rounded-xl border bg-card shadow-xs">
          <EmptyState
            icon={FolderIcon}
            title="No collections yet"
            description="Collections group works for the public site; a work can be in several."
            {...(canEdit
              ? {
                  action: (
                    <ButtonLink to="/collections/new">
                      <PlusIcon aria-hidden="true" />
                      Create collection
                    </ButtonLink>
                  ),
                }
              : {})}
          />
        </div>
      ) : (
        <ul className={GRID}>
          {items.map((collection) => (
            <CollectionCard key={collection.id} collection={collection} />
          ))}
        </ul>
      )}
      {list.data !== undefined && <CursorPager pages={pages} nextCursor={list.data.nextCursor} />}
    </div>
  );
}

/** Two images side by side (two thirds and one third), one across, or a placeholder. */
function Images({ ids = [] }: { ids: readonly string[] | undefined }) {
  const [first, second] = ids;
  return (
    <div className="flex h-36 gap-0.5 overflow-hidden bg-secondary">
      <Thumbnail
        fileSetId={first}
        size={480}
        className={cn('h-full rounded-none ring-0', second !== undefined ? 'w-2/3' : 'w-full')}
      />
      {second !== undefined && (
        <Thumbnail fileSetId={second} size={240} className="h-full w-1/3 rounded-none ring-0" />
      )}
    </div>
  );
}

function CollectionCard({ collection }: { collection: CollectionSummary }) {
  const count = collection.workCount;
  const works = `${count.toLocaleString('en-US')} ${count === 1 ? 'work' : 'works'}`;
  return (
    <li className="relative flex flex-col overflow-hidden rounded-xl border bg-card shadow-xs focus-within:ring-3 focus-within:ring-ring/50 hover:border-input">
      <Images ids={collection.thumbnailFileSetIds} />
      <div className="grid flex-1 content-start gap-2 p-4">
        <h2 className="font-heading text-lg leading-snug font-semibold">
          <TextLink
            to={`/collections/${collection.id}`}
            className="after:absolute after:inset-0 focus-visible:ring-0"
          >
            {collection.title}
          </TextLink>
        </h2>
        {collection.description !== null && collection.description.trim() !== '' && (
          <p className="line-clamp-2 text-sm text-muted-foreground">{collection.description}</p>
        )}
        <div className="flex flex-wrap gap-1.5">
          <VisibilityLabel value={collection.visibility} />
          <PublishedLabel published={collection.published} />
          {collection.featured && <FeaturedLabel />}
        </div>
        <p className="text-[13px] text-muted-foreground">
          {works} · <span className="font-mono text-[12px]">/{collection.slug}</span> · updated{' '}
          {formatDate(collection.updatedAt)}
        </p>
      </div>
    </li>
  );
}
