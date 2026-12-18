import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type Announcements,
  type DragEndEvent,
  type Modifier,
} from '@dnd-kit/core';
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  GripVerticalIcon,
  ImagesIcon,
  Loader2Icon,
  SaveIcon,
} from 'lucide-react';
import { useState, type MouseEvent } from 'react';
import { ApiError, type FileSet, type FileSetRole } from '../../api/client.js';
import { useFileSets, useReorderFileSets } from '../../api/queries.js';
import { useCan, useNotify } from '../../app/context.js';
import { EmptyState } from '../../components/EmptyState.js';
import { formatBytes, formatDuration } from '../../components/labels.js';
import { ProblemAlert } from '../../components/ProblemAlert.js';
import { SegmentedControl } from '../../components/SegmentedControl.js';
import { StatusBadge, type StatusTone } from '../../components/StatusBadge.js';
import { Thumbnail } from '../../components/Thumbnail.js';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

const ROLE_LABELS: Record<FileSetRole, string> = { A: 'Access', P: 'Preservation' };

const STATUS: Record<FileSet['status'], [StatusTone, string]> = {
  complete: ['success', 'Complete'],
  processing: ['busy', 'Processing'],
  pending: ['neutral', 'Pending'],
  failed: ['error', 'Failed'],
};

/** Moves `ids[index]` by `delta` places. */
export function move(ids: readonly string[], index: number, delta: -1 | 1): string[] {
  const target = index + delta;
  if (target < 0 || target >= ids.length) return [...ids];
  const next = [...ids];
  const [id] = next.splice(index, 1);
  if (id !== undefined) next.splice(target, 0, id);
  return next;
}

const nameOf = (fileSet: FileSet) => fileSet.label ?? fileSet.accessionNumber;

/** Rows only travel up and down the list. */
const verticalOnly: Modifier = ({ transform }) => ({ ...transform, x: 0 });

const KBD = 'rounded border border-input bg-card px-1.5 py-0.5 font-mono text-[11px]';

/**
 * The Structure tab: the work's file sets per role in display order. Editors reorder by
 * dragging a row's handle (with a pointer, or with the keyboard: Space lifts, arrow keys move,
 * Space drops; dnd-kit sortable) or with the move buttons, then save the order as one work edit.
 */
function StructureTabContent({
  workId,
  etag,
  onReload,
}: {
  workId: string;
  etag: string;
  onReload: () => void;
}) {
  const fileSets = useFileSets(workId);
  const reorder = useReorderFileSets(workId);
  const canEdit = useCan('editor');
  const notify = useNotify();
  const [role, setRole] = useState<FileSetRole>('A');
  const all = fileSets.data ?? [];
  const saved = all.filter((f) => f.role === role);
  const savedIds = saved.map((f) => f.id);
  const savedKey = `${role}:${savedIds.join(',')}`;
  const [order, setOrder] = useState<string[]>(savedIds);
  // Files the editor moved, most recent last (the rows they push aside are not marked).
  const [movedIds, setMovedIds] = useState<string[]>([]);
  const [announcement, setAnnouncement] = useState('');
  // The saved order changed (loaded, saved, other role): start from it.
  const [base, setBase] = useState(savedKey);
  if (base !== savedKey) {
    setBase(savedKey);
    setOrder(savedIds);
    setMovedIds([]);
  }

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const byId = new Map(saved.map((f) => [f.id, f]));
  const rows = order.map((id) => byId.get(id)).filter((f) => f !== undefined);
  const dirty = order.join(',') !== savedIds.join(',');
  const stale = reorder.error instanceof ApiError && reorder.error.status === 412;

  const positionOf = (id: string | number) =>
    `position ${String(order.indexOf(String(id)) + 1)} of ${String(order.length)}`;
  const labelOf = (id: string | number) => {
    const fileSet = byId.get(String(id));
    return fileSet === undefined ? 'File' : nameOf(fileSet);
  };
  const announcements: Announcements = {
    onDragStart: ({ active }) => `Picked up ${labelOf(active.id)}, ${positionOf(active.id)}.`,
    // Lifting reports the row over itself; keep the pick-up message then.
    onDragOver: ({ active, over }) =>
      over === null
        ? `${labelOf(active.id)} is no longer over the list.`
        : over.id === active.id
          ? undefined
          : `${labelOf(active.id)} moved to ${positionOf(over.id)}.`,
    onDragEnd: ({ active, over }) =>
      over === null
        ? `${labelOf(active.id)} dropped back in place.`
        : `${labelOf(active.id)} dropped at ${positionOf(over.id)}.`,
    onDragCancel: ({ active }) => `Moving ${labelOf(active.id)} was cancelled.`,
  };

  const markMoved = (id: string) => {
    setMovedIds((ids) => [...ids.filter((other) => other !== id), id]);
  };

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (over === null || active.id === over.id) return;
    const from = order.indexOf(String(active.id));
    const to = order.indexOf(String(over.id));
    if (from < 0 || to < 0) return;
    setOrder(arrayMove(order, from, to));
    markMoved(String(active.id));
  };

  const moveRow = (index: number, delta: -1 | 1) => {
    const id = order[index];
    if (id === undefined) return;
    setOrder(move(order, index, delta));
    markMoved(id);
    setAnnouncement(
      `${labelOf(id)} is now position ${String(index + delta + 1)} of ${String(order.length)}.`,
    );
  };

  const lastMoved = movedIds.at(-1);
  const moved = lastMoved !== undefined && dirty ? byId.get(lastMoved) : undefined;

  let list;
  if (fileSets.isPending) {
    list = (
      <>
        <span role="status" className="sr-only">
          Loading file sets
        </span>
        <ol aria-busy="true" className="m-0 grid list-none grid-cols-1 gap-2 p-0">
          {[0, 1, 2].map((row) => (
            <li
              key={row}
              className="flex items-center gap-4 rounded-lg border bg-card px-3 py-2 shadow-xs"
            >
              <Skeleton className="h-14 w-11" />
              <div className="grid flex-1 gap-1.5">
                <Skeleton className="h-4 w-48" />
                <Skeleton className="h-3 w-64" />
              </div>
            </li>
          ))}
        </ol>
      </>
    );
  } else if (fileSets.isError) {
    list = (
      <ProblemAlert
        error={fileSets.error}
        header="The files could not be loaded"
        onRetry={() => void fileSets.refetch()}
      />
    );
  } else if (rows.length === 0) {
    list = (
      <div className="rounded-xl border bg-card shadow-xs">
        <EmptyState
          icon={ImagesIcon}
          title={`No ${ROLE_LABELS[role].toLowerCase()} files`}
          description="Files arrive through batch ingest."
        />
      </div>
    );
  } else {
    list = (
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[verticalOnly]}
        onDragEnd={onDragEnd}
        accessibility={{
          announcements,
          screenReaderInstructions: {
            draggable:
              'To move this file, press Space, then the up and down arrow keys; press Space again to drop it, or Escape to cancel.',
          },
        }}
      >
        <SortableContext items={order} strategy={verticalListSortingStrategy} disabled={!canEdit}>
          <ol
            aria-label={`${ROLE_LABELS[role]} files in order`}
            className="m-0 grid list-none grid-cols-1 gap-2 p-0"
          >
            {rows.map((fileSet, index) => (
              <FileSetRow
                key={fileSet.id}
                fileSet={fileSet}
                index={index}
                count={rows.length}
                savedIndex={movedIds.includes(fileSet.id) ? savedIds.indexOf(fileSet.id) : index}
                canEdit={canEdit}
                onMove={moveRow}
              />
            ))}
          </ol>
        </SortableContext>
      </DndContext>
    );
  }

  return (
    <div className="grid gap-4">
      {reorder.error !== null ? (
        <ProblemAlert
          error={reorder.error}
          header={stale ? 'This work changed' : 'Saving the order failed'}
          {...(stale
            ? {
                onRetry: () => {
                  reorder.reset();
                  onReload();
                  void fileSets.refetch();
                },
              }
            : {})}
        />
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl
          label="File role"
          value={role}
          onValueChange={setRole}
          segments={(['A', 'P'] as const).map((r) => ({
            value: r,
            label: ROLE_LABELS[r],
            ...(fileSets.data !== undefined
              ? { count: all.filter((f) => f.role === r).length }
              : {}),
          }))}
        />
        {canEdit && rows.length > 1 && (
          <p className="hidden text-[13px] text-muted-foreground md:block">
            <kbd className={KBD}>Space</kbd> on a handle lifts a file, <kbd className={KBD}>↑</kbd>{' '}
            <kbd className={KBD}>↓</kbd> move it, <kbd className={KBD}>Space</kbd> drops. The arrow
            buttons do the same.
          </p>
        )}
      </div>
      {list}
      <p role="status" className="sr-only">
        {announcement}
      </p>
      {canEdit && (dirty || reorder.isPending) && (
        <div className="sticky bottom-4 z-10 flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card/95 px-4 py-3 shadow-lg backdrop-blur">
          <p className="flex items-center gap-2 text-sm text-foreground">
            <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-warning" />
            {moved !== undefined
              ? `Order changed: “${nameOf(moved)}” is now position ${String(order.indexOf(moved.id) + 1)}`
              : 'Order changed'}
          </p>
          <div className="flex gap-2">
            <Button
              variant="ghost"
              size="sm"
              disabled={reorder.isPending}
              onClick={() => {
                setOrder(savedIds);
                setMovedIds([]);
              }}
            >
              Reset order
            </Button>
            <Button
              size="sm"
              disabled={!dirty || reorder.isPending}
              onClick={() => {
                reorder.mutate(
                  { role, fileSetIds: order, etag },
                  {
                    onSuccess: () => {
                      notify({ type: 'success', content: 'Saved the new order.' });
                    },
                  },
                );
              }}
            >
              {reorder.isPending ? (
                <Loader2Icon aria-hidden="true" className="animate-spin" />
              ) : (
                <SaveIcon aria-hidden="true" />
              )}
              Save order
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** One file in the sortable list: handle, position, thumbnail, facts, status, move buttons. */
function FileSetRow({
  fileSet,
  index,
  count,
  savedIndex,
  canEdit,
  onMove,
}: {
  fileSet: FileSet;
  index: number;
  count: number;
  /** Where the file is in the saved order, when the editor moved it (else `index`). */
  savedIndex: number;
  canEdit: boolean;
  onMove: (index: number, delta: -1 | 1) => void;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: fileSet.id, disabled: !canEdit });
  const name = nameOf(fileSet);
  const [tone, status] = STATUS[fileSet.status];
  const dims =
    fileSet.width !== null && fileSet.height !== null
      ? ` · ${String(fileSet.width)}×${String(fileSet.height)}`
      : '';
  const duration = fileSet.durationMs !== null ? ` · ${formatDuration(fileSet.durationMs)}` : '';

  const moveBy = (delta: -1 | 1, event: MouseEvent<HTMLButtonElement>) => {
    const target = index + delta;
    onMove(index, delta);
    // The pressed button is disabled at either end of the list; keep focus on its partner.
    if (target === 0 || target === count - 1) {
      const group = event.currentTarget.parentElement;
      const other = target === 0 ? 'down' : 'up';
      requestAnimationFrame(() => {
        group?.querySelector<HTMLElement>(`[data-move="${other}"]`)?.focus();
      });
    }
  };

  return (
    <li
      ref={setNodeRef}
      style={{
        transform: CSS.Translate.toString(transform),
        transition: transition,
      }}
      className={cn(
        'relative flex items-center gap-3 rounded-lg border bg-card px-3 py-2 shadow-xs sm:gap-4',
        isDragging && 'z-10 border-primary shadow-lg ring-3 ring-primary/20',
      )}
    >
      {canEdit && (
        <button
          type="button"
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          aria-label={`Reorder ${name}`}
          className="grid h-9 w-6 shrink-0 cursor-grab touch-none place-items-center rounded-md text-muted-foreground outline-none hover:bg-secondary hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 active:cursor-grabbing"
        >
          <GripVerticalIcon aria-hidden="true" className="size-4" />
        </button>
      )}
      <span className="w-6 shrink-0 text-right text-sm text-muted-foreground tabular-nums">
        {index + 1}
      </span>
      <Thumbnail
        fileSetId={fileSet.hasImage ? fileSet.id : null}
        alt={`Thumbnail of ${name}`}
        size={80}
        className="h-14 w-11"
      />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
          <span className="truncate">{name}</span>
          {savedIndex !== index && (
            <Badge variant="busy">moved from {String(savedIndex + 1)}</Badge>
          )}
        </p>
        <p className="truncate text-[13px] text-muted-foreground">
          {fileSet.accessionNumber} · {formatBytes(fileSet.size)}
          {dims}
          {duration}
        </p>
      </div>
      <StatusBadge
        tone={tone}
        className={cn(fileSet.status === 'complete' && 'hidden sm:inline-flex')}
      >
        {status}
      </StatusBadge>
      {canEdit && (
        <div className="flex shrink-0 gap-0.5">
          <Button
            variant="ghost"
            size="icon-sm"
            data-move="up"
            aria-label={`Move ${name} up`}
            disabled={index === 0}
            onClick={(event) => {
              moveBy(-1, event);
            }}
          >
            <ArrowUpIcon aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            data-move="down"
            aria-label={`Move ${name} down`}
            disabled={index === count - 1}
            onClick={(event) => {
              moveBy(1, event);
            }}
          >
            <ArrowDownIcon aria-hidden="true" />
          </Button>
        </div>
      )}
    </li>
  );
}

/** Structure tab of the work editor (see StructureTabContent). */
export function StructureTab(props: { workId: string; etag: string; onReload: () => void }) {
  return (
    <div className="pt-2">
      <StructureTabContent {...props} />
    </div>
  );
}
