import type { ModsRecord } from '@cdl/domain/profile';
import { toModsXml } from '@cdl/domain/mods-serialize';
import { ChevronDownIcon, ChevronUpIcon, HistoryIcon } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import type { WorkRevision } from '../../api/client.js';
import { useRevisions } from '../../api/queries.js';
import { EmptyState } from '../../components/EmptyState.js';
import { formatDate } from '../../components/labels.js';
import { ProblemAlert } from '../../components/ProblemAlert.js';
import { SegmentedControl } from '../../components/SegmentedControl.js';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { diffSnapshots, summarize, type FieldChange } from './history-diff.js';

type View = 'changes' | 'record' | 'xml';

/** A version with what it changed against the one before it (when that one is loaded). */
interface Entry {
  readonly revision: WorkRevision;
  readonly previous: WorkRevision | undefined;
  /** False when the version before this one is not in the loaded history. */
  readonly comparable: boolean;
  readonly changes: readonly FieldChange[];
  readonly summary: string;
}

function entriesOf(items: readonly WorkRevision[]): Entry[] {
  return items.map((revision, index) => {
    const previous = items[index + 1];
    const first = revision.version === 1;
    const comparable = previous !== undefined || first;
    const changes = comparable ? diffSnapshots(previous?.snapshot, revision.snapshot) : [];
    return {
      revision,
      previous,
      comparable,
      changes,
      summary: comparable ? summarize(changes, first) : 'Earlier versions not loaded',
    };
  });
}

/**
 * The History tab: every saved version of the work, newest first, as a timeline; the chosen
 * version shows what it changed field by field against the version before it (computed here
 * from the two snapshots), its full record, or its MODS XML.
 */
function HistoryTabContent({ workId }: { workId: string }) {
  const revisions = useRevisions(workId);
  const items = revisions.data?.items;
  const entries = useMemo(() => entriesOf(items ?? []), [items]);
  const [selected, setSelected] = useState<number | undefined>();
  const current = entries.find((e) => e.revision.version === selected) ?? entries[0];

  if (revisions.isPending) {
    return (
      <div className="grid gap-6 lg:grid-cols-[320px_minmax(0,1fr)]">
        <span role="status" className="sr-only">
          Loading history
        </span>
        <div className="grid content-start gap-3">
          {[0, 1, 2].map((row) => (
            <Skeleton key={row} className="h-14 w-full rounded-lg" />
          ))}
        </div>
        <Skeleton className="h-64 w-full rounded-xl" />
      </div>
    );
  }
  if (revisions.isError) {
    return (
      <ProblemAlert
        error={revisions.error}
        header="The history could not be loaded"
        onRetry={() => void revisions.refetch()}
      />
    );
  }
  if (current === undefined) {
    return (
      <div className="rounded-xl border bg-card font-sans shadow-xs">
        <EmptyState
          icon={HistoryIcon}
          title="No history"
          description="Each save adds a version here."
        />
      </div>
    );
  }

  return (
    <div className="grid items-start gap-6 lg:grid-cols-[320px_minmax(0,1fr)]">
      <nav aria-label="Versions">
        <ol className="m-0 grid list-none gap-1 p-0">
          {entries.map((entry, index) => (
            <TimelineItem
              key={entry.revision.version}
              entry={entry}
              active={entry === current}
              last={index === entries.length - 1}
              onSelect={() => {
                setSelected(entry.revision.version);
              }}
            />
          ))}
        </ol>
        {revisions.data.nextCursor !== null && (
          <p className="mt-3 px-3 text-[13px] text-muted-foreground">
            Showing the latest {entries.length} versions.
          </p>
        )}
      </nav>
      <VersionDetail key={current.revision.version} entry={current} />
    </div>
  );
}

function TimelineItem({
  entry,
  active,
  last,
  onSelect,
}: {
  entry: Entry;
  active: boolean;
  last: boolean;
  onSelect: () => void;
}) {
  const { revision } = entry;
  return (
    <li className="relative">
      {!last && (
        <span
          aria-hidden="true"
          className="absolute top-10 -bottom-1 left-[1.625rem] w-px bg-border"
        />
      )}
      <button
        type="button"
        aria-current={active ? 'true' : undefined}
        onClick={onSelect}
        className={cn(
          'relative flex w-full cursor-pointer gap-3 rounded-lg p-3 text-left outline-none hover:bg-secondary focus-visible:ring-3 focus-visible:ring-ring/50',
          active && 'bg-primary/5 ring-1 ring-primary/25 hover:bg-primary/5',
        )}
      >
        <span
          className={cn(
            'grid size-7 shrink-0 place-items-center rounded-full text-xs font-semibold tabular-nums',
            active ? 'bg-primary text-primary-foreground' : 'bg-secondary ring-1 ring-input',
          )}
        >
          <span aria-hidden="true">v{revision.version}</span>
          <span className="sr-only">Version {revision.version}:</span>
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium">{entry.summary}</span>
          <span className="block text-[13px] text-muted-foreground">
            {revision.createdBy ?? 'Unknown'} · {formatDate(revision.createdAt)}
          </span>
        </span>
      </button>
    </li>
  );
}

const KIND = {
  added: { mark: '+', label: 'Added', tone: 'bg-success/8' },
  removed: { mark: '−', label: 'Removed', tone: 'bg-destructive/8' },
  changed: { mark: '~', label: 'Changed', tone: 'bg-warning/8' },
  unchanged: { mark: '', label: 'Unchanged', tone: '' },
} as const;

function DiffRow({ change }: { change: FieldChange }) {
  const kind = KIND[change.kind];
  return (
    <li
      className={cn(
        'grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-2 gap-y-0.5 rounded-md px-3 py-2 font-mono text-[13px] sm:grid-cols-[1.25rem_minmax(8rem,13rem)_minmax(0,1fr)]',
        kind.tone,
      )}
    >
      <span aria-hidden="true" className="font-bold">
        {kind.mark}
      </span>
      <span className="break-all text-muted-foreground">
        <span className="sr-only">{kind.label}: </span>
        {change.path}
      </span>
      <span className="col-start-2 whitespace-pre-wrap break-words sm:col-start-auto">
        {change.kind === 'changed' ? (
          <>
            <del className="text-muted-foreground">{change.before}</del>
            <span aria-hidden="true"> → </span>
            <span className="sr-only">, now </span>
            <ins className="no-underline">{change.after}</ins>
          </>
        ) : (
          (change.after ?? change.before)
        )}
      </span>
    </li>
  );
}

function VersionDetail({ entry }: { entry: Entry }) {
  const headingId = useId();
  const [view, setView] = useState<View>('changes');
  const [showUnchanged, setShowUnchanged] = useState(false);
  const { revision, previous, comparable, changes } = entry;
  const changed = changes.filter((c) => c.kind !== 'unchanged');
  const unchanged = changes.filter((c) => c.kind === 'unchanged');
  const title =
    revision.version === 1
      ? 'Version 1, as created'
      : previous !== undefined
        ? `Version ${String(revision.version)} compared with version ${String(previous.version)}`
        : `Version ${String(revision.version)}`;

  let body;
  if (view === 'xml') {
    body = <ModsXml snapshot={revision.snapshot} />;
  } else if (view === 'record') {
    body = (
      <ul aria-label="Full record" className="m-0 grid list-none gap-1 p-0">
        {diffSnapshots(undefined, revision.snapshot).map((change) => (
          <DiffRow key={change.path} change={{ ...change, kind: 'unchanged' }} />
        ))}
      </ul>
    );
  } else if (!comparable) {
    body = (
      <p className="text-muted-foreground">
        The version before this one is not loaded, so there is nothing to compare it with. See its
        full record instead.
      </p>
    );
  } else {
    body = (
      <div className="grid gap-3">
        {changed.length === 0 ? (
          <p className="text-muted-foreground">
            No catalog fields changed in this version. Saves such as a new file order add a version
            without changing fields.
          </p>
        ) : (
          <ul aria-label="Changes" className="m-0 grid list-none gap-1.5 p-0">
            {changed.map((change) => (
              <DiffRow key={`${change.kind}:${change.path}`} change={change} />
            ))}
          </ul>
        )}
        {unchanged.length > 0 && (
          <div className="grid gap-2">
            {showUnchanged && (
              <ul aria-label="Unchanged fields" className="m-0 grid list-none gap-1 p-0">
                {unchanged.map((change) => (
                  <DiffRow key={change.path} change={change} />
                ))}
              </ul>
            )}
            <div>
              <Button
                variant="ghost"
                size="sm"
                className="-ml-2 text-muted-foreground"
                aria-expanded={showUnchanged}
                onClick={() => {
                  setShowUnchanged(!showUnchanged);
                }}
              >
                {showUnchanged ? (
                  <ChevronUpIcon aria-hidden="true" />
                ) : (
                  <ChevronDownIcon aria-hidden="true" />
                )}
                {showUnchanged
                  ? 'Hide unchanged fields'
                  : `Show ${String(unchanged.length)} unchanged ${unchanged.length === 1 ? 'field' : 'fields'}`}
              </Button>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <section aria-labelledby={headingId} className="min-w-0 rounded-xl border bg-card shadow-xs">
      <header className="grid gap-3 px-5 pt-4 pb-3">
        <div>
          <h2 id={headingId} className="font-heading text-[17px] font-semibold text-foreground">
            {title}
          </h2>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            {revision.createdBy ?? 'Unknown'} · {formatDate(revision.createdAt)}
          </p>
        </div>
        <SegmentedControl
          label="Show"
          value={view}
          onValueChange={setView}
          className="max-w-full overflow-x-auto"
          segments={[
            { value: 'changes', label: 'Changes' },
            { value: 'record', label: 'Full record' },
            { value: 'xml', label: 'MODS XML' },
          ]}
        />
      </header>
      <div className="px-5 pb-5">{body}</div>
    </section>
  );
}

function ModsXml({ snapshot }: { snapshot: Record<string, unknown> }) {
  const xml = useMemo(() => {
    try {
      return toModsXml(snapshot['mods'] as ModsRecord);
    } catch {
      return undefined;
    }
  }, [snapshot]);
  if (xml === undefined) {
    return <p className="text-muted-foreground">This version’s record cannot be shown as MODS.</p>;
  }
  return (
    <pre
      tabIndex={0}
      aria-label="MODS XML"
      className="max-h-[32rem] overflow-auto rounded-md bg-secondary p-3 font-mono text-xs whitespace-pre"
    >
      {xml}
    </pre>
  );
}

/** History tab of the work editor (see HistoryTabContent). */
export function HistoryTab(props: { workId: string }) {
  return (
    <div className="pt-2">
      <HistoryTabContent {...props} />
    </div>
  );
}
