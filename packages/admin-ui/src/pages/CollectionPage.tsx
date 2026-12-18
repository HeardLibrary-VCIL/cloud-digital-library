import { Loader2Icon, Trash2Icon } from 'lucide-react';
import { useId, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { ApiError } from '../api/client.js';
import {
  useCollection,
  useCreateCollection,
  useDeleteCollection,
  useUpdateCollection,
} from '../api/queries.js';
import { useBreadcrumbs, useCan, useNotify } from '../app/context.js';
import { ButtonLink } from '../components/ButtonLink.js';
import { ConfirmDelete } from '../components/ConfirmDelete.js';
import { VisibilityLabel } from '../components/labels.js';
import { PageHeader } from '../components/PageHeader.js';
import { ProblemAlert } from '../components/ProblemAlert.js';
import {
  changedFields,
  CollectionFields,
  createOf,
  draftOf,
  EMPTY,
  hasLocalErrors,
  mergedErrors,
  patchOf,
  type Draft,
} from './collection/CollectionFields.js';
import { memberCountText, Members, useMembers } from './collection/Members.js';
import { FeaturedLabel, PublishedLabel, SaveBar, unsavedText } from './collection/parts.js';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';

export { slugify } from './collection/CollectionFields.js';

function SubmitButton({
  busy,
  children,
  ...props
}: { busy: boolean; children: string } & {
  form?: string;
  disabled?: boolean;
  size?: 'sm' | 'default';
}) {
  return (
    <Button type="submit" aria-busy={busy || undefined} {...props}>
      {busy && <Loader2Icon aria-hidden="true" className="animate-spin" />}
      {children}
    </Button>
  );
}

/** `/collections/new`: the details form; the slug follows the title until edited. */
export function NewCollectionPage() {
  useBreadcrumbs([
    { text: 'Collections', href: '/collections' },
    { text: 'Create collection', href: '/collections/new' },
  ]);
  const create = useCreateCollection();
  const navigate = useNavigate();
  const notify = useNotify();
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [slugTouched, setSlugTouched] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const errors = mergedErrors(draft, attempted, create.error);

  return (
    <div className="grid max-w-4xl gap-5">
      <PageHeader
        title="Create collection"
        description="A curated group of works for the public site. Add works once it is created."
      />
      <form
        noValidate
        className="grid gap-5"
        onSubmit={(event) => {
          event.preventDefault();
          setAttempted(true);
          if (hasLocalErrors(draft)) return;
          create.mutate(createOf(draft), {
            onSuccess: (collection) => {
              notify({ type: 'success', content: `Created ${collection.title}.` });
              void navigate(`/collections/${collection.id}`);
            },
          });
        }}
      >
        {create.error !== null && errors.size === 0 && (
          <ProblemAlert error={create.error} header="The collection could not be created" />
        )}
        <CollectionFields
          draft={draft}
          errors={errors}
          readOnly={false}
          autoSlug={!slugTouched}
          onChange={(next) => {
            if (next.slug !== draft.slug && next.title === draft.title) setSlugTouched(true);
            setDraft(next);
          }}
        />
        <div className="flex justify-end gap-2">
          <ButtonLink to="/collections" variant="ghost">
            Cancel
          </ButtonLink>
          <SubmitButton busy={create.isPending} disabled={create.isPending}>
            Create collection
          </SubmitButton>
        </div>
      </form>
    </div>
  );
}

function CollectionSkeleton() {
  return (
    <div className="grid gap-5" aria-busy="true">
      <span role="status" className="sr-only">
        Loading the collection
      </span>
      <div className="grid gap-2">
        <Skeleton className="h-8 w-72" />
        <Skeleton className="h-4 w-56" />
      </div>
      <Skeleton className="h-72 rounded-xl" />
      <Skeleton className="h-48 rounded-xl" />
    </div>
  );
}

/** `/collections/:id`: the details form with a save bar, its members, and Delete for admins. */
export function CollectionPage() {
  const { id = '' } = useParams();
  const query = useCollection(id);
  const update = useUpdateCollection(id);
  const remove = useDeleteCollection(id);
  const members = useMembers(id);
  const canEdit = useCan('editor');
  const canDelete = useCan('admin');
  const navigate = useNavigate();
  const notify = useNotify();
  const formId = useId();
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [attempted, setAttempted] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const saved = query.data?.collection;
  useBreadcrumbs([
    { text: 'Collections', href: '/collections' },
    { text: saved?.title ?? 'Collection', href: `/collections/${id}` },
  ]);

  // A new version arrived (loaded, saved, reloaded after 412): start from it.
  const savedKey = saved !== undefined ? `${saved.id}:${String(saved.version)}` : '';
  const [base, setBase] = useState('');
  if (saved !== undefined && base !== savedKey) {
    setBase(savedKey);
    setDraft(draftOf(saved));
  }

  if (query.isPending) return <CollectionSkeleton />;
  if (query.isError || saved === undefined) {
    return (
      <div className="grid gap-5">
        <PageHeader title="Collection" />
        <ProblemAlert
          error={query.error}
          header="The collection could not be loaded"
          onRetry={() => void query.refetch()}
        />
      </div>
    );
  }
  const etag = query.data.etag;
  const patch = patchOf(saved, draft);
  const changed = changedFields(patch);
  const dirty = changed.length > 0;
  const errors = mergedErrors(draft, attempted, update.error);
  const stale = update.error instanceof ApiError && update.error.status === 412;
  const count = memberCountText(members.data);

  return (
    <div className="grid gap-5">
      <PageHeader
        title={saved.title}
        meta={[
          <span key="slug" className="font-mono text-[13px]">
            /{saved.slug}
          </span>,
          <VisibilityLabel key="visibility" value={saved.visibility} />,
          <PublishedLabel key="published" published={saved.published} />,
          ...(saved.featured ? [<FeaturedLabel key="featured" />] : []),
          ...(count !== undefined ? [count] : []),
        ]}
        actions={
          canDelete ? (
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
          ) : undefined
        }
      />
      <form
        id={formId}
        noValidate
        className="grid gap-5"
        onSubmit={(event) => {
          event.preventDefault();
          setAttempted(true);
          if (hasLocalErrors(draft) || !dirty) return;
          update.mutate(
            { patch, etag },
            {
              onSuccess: () => {
                notify({ type: 'success', content: 'Saved the collection.' });
                setAttempted(false);
              },
            },
          );
        }}
      >
        {update.error !== null && errors.size === 0 && (
          <ProblemAlert
            error={update.error}
            header={stale ? 'This collection changed' : 'Saving failed'}
            {...(stale
              ? {
                  onRetry: () => {
                    update.reset();
                    void query.refetch();
                  },
                }
              : {})}
          />
        )}
        <CollectionFields
          draft={draft}
          errors={errors}
          readOnly={!canEdit}
          autoSlug={false}
          onChange={setDraft}
        />
      </form>
      <Members collectionId={id} />
      {canEdit && (
        <SaveBar status={unsavedText(changed)}>
          <Button
            variant="ghost"
            size="sm"
            disabled={!dirty || update.isPending}
            onClick={() => {
              setDraft(draftOf(saved));
              setAttempted(false);
              update.reset();
            }}
          >
            Discard changes
          </Button>
          <SubmitButton
            form={formId}
            size="sm"
            busy={update.isPending}
            disabled={!dirty || update.isPending}
          >
            Save
          </SubmitButton>
        </SaveBar>
      )}
      <ConfirmDelete
        visible={confirming}
        title="Delete collection"
        busy={remove.isPending}
        onCancel={() => {
          setConfirming(false);
          remove.reset();
        }}
        onConfirm={() => {
          remove.mutate(etag, {
            onSuccess: () => {
              notify({ type: 'success', content: `Deleted ${saved.title}.` });
              void navigate('/collections');
            },
          });
        }}
      >
        <div className="grid gap-3">
          <p>
            Delete <strong className="font-medium text-foreground">{saved.title}</strong>? Its works
            stay; they just leave the collection.
          </p>
          {remove.error !== null && <ProblemAlert error={remove.error} />}
        </div>
      </ConfirmDelete>
    </div>
  );
}
