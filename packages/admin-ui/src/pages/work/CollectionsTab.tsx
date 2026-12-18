import { FolderIcon, Loader2Icon, PlusIcon } from 'lucide-react';
import { useState } from 'react';
import type { WorkCollection } from '../../api/client.js';
import { useAllCollections, useMembership, useWorkCollections } from '../../api/queries.js';
import { useCan, useNotify } from '../../app/context.js';
import { TextLink } from '../../components/ButtonLink.js';
import { DataTable } from '../../components/DataTable.js';
import { EmptyState } from '../../components/EmptyState.js';
import { Combobox, FormField, type Option } from '../../components/form.js';
import { SectionTitle } from '../../components/PageHeader.js';
import { ProblemAlert } from '../../components/ProblemAlert.js';
import { StatusBadge } from '../../components/StatusBadge.js';
import { Button } from '@/components/ui/button';

/** The Collections tab: where the work appears, and adding it to or removing it from others. */
function CollectionsTabContent({ workId }: { workId: string }) {
  const memberships = useWorkCollections(workId);
  const canEdit = useCan('editor');
  // Every role reads the list: it gives each membership its published state, and editors pick from it.
  const all = useAllCollections();
  const membership = useMembership();
  const notify = useNotify();
  const [choice, setChoice] = useState<Option | null>(null);
  const [query, setQuery] = useState('');
  const items = memberships.data;
  const memberIds = new Set((items ?? []).map((c) => c.id));
  const published = new Map((all.data ?? []).map((c) => [c.id, c.published]));
  const options: Option[] = (all.data ?? [])
    .filter((c) => !memberIds.has(c.id))
    .map((c) => ({ value: c.id, label: c.title, description: c.slug }));
  // Filtered here rather than by the combobox, so that typing over a choice also drops it (Add
  // must never add a collection the field no longer shows).
  const needle = choice !== null && query === choice.label ? '' : query.trim().toLowerCase();
  const matches = options.filter(
    (o) => o.label.toLowerCase().includes(needle) || (o.description ?? '').includes(needle),
  );

  const change = (collectionId: string, member: boolean, title: string) => {
    membership.mutate(
      { collectionId, workId, member },
      {
        onSuccess: () => {
          notify({
            type: 'success',
            content: member ? `Added to ${title}.` : `Removed from ${title}.`,
          });
          setChoice(null);
        },
      },
    );
  };

  const count = items?.length ?? 0;
  const heading =
    count === 0
      ? 'Collections'
      : `In ${String(count)} ${count === 1 ? 'collection' : 'collections'}`;

  return (
    <div className="grid gap-4">
      {membership.error !== null ? (
        <ProblemAlert error={membership.error} header="The change was not saved" />
      ) : null}
      <DataTable<WorkCollection>
        label="Collections of this work"
        items={items}
        getRowId={(c) => c.id}
        loading={memberships.isPending}
        loadingText="Loading collections"
        error={memberships.error}
        onRetry={() => void memberships.refetch()}
        toolbar={
          <SectionTitle description="A work can belong to any number of collections.">
            {heading}
          </SectionTitle>
        }
        empty={
          <EmptyState
            icon={FolderIcon}
            title="Not in any collection"
            description={canEdit ? 'Add it to one below.' : 'Editors can add it to a collection.'}
          />
        }
        columns={[
          {
            id: 'title',
            header: 'Collection',
            cell: (c) => (
              <div className="grid">
                <TextLink to={`/collections/${c.id}`}>{c.title}</TextLink>
                <span className="font-mono text-xs text-muted-foreground">{c.slug}</span>
              </div>
            ),
          },
          {
            id: 'position',
            header: 'Position',
            className: 'hidden w-28 tabular-nums sm:table-cell',
            cell: (c) => String(c.position),
          },
          {
            id: 'status',
            header: 'Status',
            className: 'w-40',
            cell: (c) => {
              const state = published.get(c.id);
              if (state === undefined) return <span className="text-muted-foreground">—</span>;
              return state ? (
                <StatusBadge tone="success" appearance="pill">
                  Published
                </StatusBadge>
              ) : (
                <StatusBadge tone="warning" appearance="pill">
                  Not published
                </StatusBadge>
              );
            },
          },
          ...(canEdit
            ? [
                {
                  id: 'remove',
                  header: <span className="sr-only">Remove</span>,
                  className: 'w-24 text-right',
                  cell: (c: WorkCollection) => (
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Remove from ${c.title}`}
                      disabled={membership.isPending}
                      onClick={() => {
                        change(c.id, false, c.title);
                      }}
                    >
                      Remove
                    </Button>
                  ),
                },
              ]
            : []),
        ]}
        {...(canEdit
          ? {
              footer: (
                <form
                  className="flex flex-wrap items-end gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (choice !== null) change(choice.value, true, choice.label);
                  }}
                >
                  <FormField
                    label="Add to collection"
                    className="w-full max-w-96"
                    {...(all.isError ? { error: 'The collections could not be loaded.' } : {})}
                  >
                    {(control) => (
                      <Combobox
                        {...control}
                        options={matches}
                        value={choice}
                        onValueChange={setChoice}
                        onInputValueChange={(text) => {
                          setQuery(text);
                          if (choice !== null && text !== choice.label) setChoice(null);
                        }}
                        placeholder={all.isPending ? 'Loading collections…' : 'Choose a collection'}
                        emptyText={all.isPending ? 'Loading collections…' : 'No other collections.'}
                      />
                    )}
                  </FormField>
                  <Button type="submit" disabled={choice === null || membership.isPending}>
                    {membership.isPending && membership.variables.member ? (
                      <Loader2Icon aria-hidden="true" className="animate-spin" />
                    ) : (
                      <PlusIcon aria-hidden="true" />
                    )}
                    Add
                  </Button>
                </form>
              ),
            }
          : {})}
      />
    </div>
  );
}

/** Collections tab of the work editor (see CollectionsTabContent). */
export function CollectionsTab(props: { workId: string }) {
  return (
    <div className="pt-2">
      <CollectionsTabContent {...props} />
    </div>
  );
}
