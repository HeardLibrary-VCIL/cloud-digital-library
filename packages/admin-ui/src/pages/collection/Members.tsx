import { LibraryIcon, Loader2Icon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { WorkSummary } from '../../api/client.js';
import { useMembership, useWorkList } from '../../api/queries.js';
import { useWorkDetails } from '../../api/work-list-queries.js';
import { useCan, useNotify } from '../../app/context.js';
import { TextLink } from '../../components/ButtonLink.js';
import { useCursorPages } from '../../components/cursor-pages.js';
import { DataTable, type DataTableColumn } from '../../components/DataTable.js';
import { EmptyState } from '../../components/EmptyState.js';
import { Combobox, FormField, type Option } from '../../components/form.js';
import { VisibilityLabel } from '../../components/labels.js';
import { ProblemAlert } from '../../components/ProblemAlert.js';
import { SectionCard } from '../../components/SectionCard.js';
import { Thumbnail } from '../../components/Thumbnail.js';
import { Button } from '@/components/ui/button';

const MEMBERS_PAGE = 25;

/** The members' first page, shared with the page header's count (same query key). */
export function useMembers(collectionId: string, cursor?: string) {
  return useWorkList({ collection: [collectionId], cursor, limit: MEMBERS_PAGE });
}

/** "4 works", or "25+ works" when there are more pages; undefined while loading. */
export function memberCountText(
  page: { items: readonly unknown[]; nextCursor: string | null } | undefined,
): string | undefined {
  if (page === undefined) return undefined;
  const count = `${String(page.items.length)}${page.nextCursor !== null ? '+' : ''}`;
  return `${count} ${count === '1' ? 'work' : 'works'}`;
}

function useDebounced(value: string, ms: number): string {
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

const titleOf = (w: WorkSummary) => w.title ?? w.accessionNumber;

/**
 * "Works in this collection": the members a page at a time, Remove per row and, for editors,
 * a search-to-add picker that asks the Admin API's keyword search as you type.
 */
export function Members({ collectionId }: { collectionId: string }) {
  const pages = useCursorPages();
  const members = useMembers(collectionId, pages.cursor);
  const canEdit = useCan('editor');
  const membership = useMembership();
  const notify = useNotify();
  const firstPage = useMembers(collectionId);

  const details = useWorkDetails(members.data?.items.map((w) => w.id) ?? []);

  const removing = membership.isPending && !membership.variables.member;
  const columns: DataTableColumn<WorkSummary>[] = [
    {
      id: 'image',
      header: <span className="sr-only">Image</span>,
      className: 'w-14 pr-0',
      cell: (w) => <Thumbnail fileSetId={details.get(w.id)?.representativeFileSetId} />,
    },
    {
      id: 'title',
      header: 'Work',
      cell: (w) => (
        <>
          <TextLink to={`/works/${w.id}`} className="line-clamp-2">
            {w.title ?? '(untitled)'}
          </TextLink>
          {/* Phones have no Accession column. */}
          <span className="block font-mono text-xs text-muted-foreground sm:hidden">
            {w.accessionNumber}
          </span>
        </>
      ),
    },
    {
      id: 'accession',
      header: 'Accession',
      className: 'hidden sm:table-cell',
      cell: (w) => (
        <span className="font-mono text-[13px] text-muted-foreground">{w.accessionNumber}</span>
      ),
    },
    {
      id: 'visibility',
      header: 'Visibility',
      className: 'hidden md:table-cell',
      cell: (w) => <VisibilityLabel value={w.visibility} />,
    },
    ...(canEdit
      ? [
          {
            id: 'remove',
            header: <span className="sr-only">Remove</span>,
            className: 'w-24 text-right',
            cell: (w: WorkSummary) => {
              const busy = removing && membership.variables.workId === w.id;
              return (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Remove ${titleOf(w)}`}
                  disabled={membership.isPending}
                  aria-busy={busy || undefined}
                  onClick={() => {
                    membership.mutate(
                      { collectionId, workId: w.id, member: false },
                      {
                        onSuccess: () => {
                          notify({ type: 'success', content: `Removed ${w.accessionNumber}.` });
                        },
                      },
                    );
                  }}
                >
                  {busy && <Loader2Icon aria-hidden="true" className="animate-spin" />}
                  Remove
                </Button>
              );
            },
          },
        ]
      : []),
  ];

  return (
    <SectionCard title="Works in this collection" count={memberCountText(firstPage.data)} flush>
      {membership.error !== null && (
        <div className="px-5 pt-4">
          <ProblemAlert
            error={membership.error}
            header={
              membership.variables.member
                ? 'The work could not be added'
                : 'The work could not be removed'
            }
          />
        </div>
      )}
      <DataTable<WorkSummary>
        label="Works in this collection"
        className="rounded-none border-0 shadow-none"
        columns={columns}
        items={members.data?.items}
        getRowId={(w) => w.id}
        loading={members.isPending || (members.isFetching && members.isPlaceholderData)}
        loadingText="Loading members"
        error={members.isError ? members.error : undefined}
        onRetry={() => void members.refetch()}
        pagination={{ pages, nextCursor: members.data?.nextCursor }}
        empty={
          <EmptyState
            icon={LibraryIcon}
            title="No works yet"
            description={
              canEdit
                ? 'Search for works below to add them. A work can be in any number of collections.'
                : 'Editors add works to collections.'
            }
            className="py-8"
          />
        }
      />
      {canEdit && (
        <AddWork
          collectionId={collectionId}
          members={members.data?.items ?? []}
          busy={membership.isPending}
          onAdd={(work, done) => {
            membership.mutate(
              { collectionId, workId: work.id, member: true },
              {
                onSuccess: () => {
                  notify({ type: 'success', content: `Added ${work.accessionNumber}.` });
                },
                onSettled: done,
              },
            );
          }}
        />
      )}
    </SectionCard>
  );
}

function AddWork(props: {
  collectionId: string;
  members: readonly WorkSummary[];
  busy: boolean;
  onAdd: (work: WorkSummary, done: () => void) => void;
}) {
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<Option | null>(null);
  // A new key empties the picker after an add; focus then returns to its input.
  const [round, setRound] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const q = useDebounced(text.trim(), 250);
  const candidates = useWorkList({ q, limit: 10 }, q !== '');
  const memberIds = new Set(props.members.map((w) => w.id));
  const found = (q !== '' ? (candidates.data?.items ?? []) : []).filter(
    (w) => !memberIds.has(w.id),
  );
  const options: Option[] = found.map((w) => ({
    value: w.id,
    label: titleOf(w),
    description: w.accessionNumber,
  }));
  const searching = text.trim() !== '' && (q !== text.trim() || candidates.isFetching);

  useEffect(() => {
    if (round > 0) box.current?.querySelector('input')?.focus();
  }, [round]);

  return (
    <div className="border-t px-5 pt-4 pb-5">
      <FormField
        label="Add a work"
        description="Search by title, keyword or accession number"
        error={candidates.isError ? 'The search failed; try again.' : undefined}
        className="max-w-xl"
      >
        {(control) => (
          <div ref={box} className="relative">
            <Combobox
              key={round}
              {...control}
              options={options}
              value={picked}
              placeholder="Search works"
              disabled={props.busy && picked !== null}
              emptyText={
                text.trim() === ''
                  ? 'Type to search works.'
                  : searching
                    ? 'Searching…'
                    : 'No matching works.'
              }
              onInputValueChange={setText}
              onValueChange={(option) => {
                const work = found.find((w) => w.id === option?.value);
                if (work === undefined) return;
                setPicked(option);
                props.onAdd(work, () => {
                  setPicked(null);
                  setText('');
                  setRound((n) => n + 1);
                });
              }}
            />
            {searching && (
              <span role="status" className="sr-only">
                Searching
              </span>
            )}
          </div>
        )}
      </FormField>
    </div>
  );
}
