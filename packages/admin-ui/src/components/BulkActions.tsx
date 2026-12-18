import { EyeIcon, EyeOffIcon, FolderPlusIcon, Loader2Icon, XIcon } from 'lucide-react';
import { useState } from 'react';
import {
  describeBulk,
  useBulkWorks,
  type BulkAction,
  type BulkSelection,
} from '../api/bulk-queries.js';
import { useNotify } from '../app/context.js';
import { CollectionPicker } from './CollectionPicker.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import type { Option } from './form.js';
import { describeError } from './ProblemAlert.js';
import { Button } from '@/components/ui/button';

/**
 * Publish, unpublish or add to a collection many works at once (ADR 0044): the selected works
 * of the works list, or every work of a batch. `label` names the selection ("3 selected"),
 * `onDone` runs after a successful action (e.g. to clear the selection).
 */
export function BulkActions({
  selection,
  label,
  onClear,
  onDone,
}: {
  readonly selection: BulkSelection;
  readonly label?: string;
  readonly onClear?: () => void;
  readonly onDone?: () => void;
}) {
  const bulk = useBulkWorks();
  const notify = useNotify();
  const [adding, setAdding] = useState(false);
  const [collection, setCollection] = useState<Option | null>(null);

  const run = (action: BulkAction, title?: string) => {
    bulk.mutate(
      { action, selection },
      {
        onSuccess: (totals) => {
          setAdding(false);
          setCollection(null);
          notify({ type: 'success', content: describeBulk(action.kind, totals, title) });
          onDone?.();
        },
        onError: (error) => {
          setAdding(false);
          notify({ type: 'error', content: describeError(error) });
        },
      },
    );
  };
  const busy = (kind: BulkAction['kind']) => bulk.isPending && bulk.variables.action.kind === kind;
  const spinner = <Loader2Icon aria-hidden="true" className="animate-spin" />;

  return (
    <div role="group" aria-label="Bulk actions" className="flex flex-wrap items-center gap-2">
      {label !== undefined && (
        <span className="mr-1 text-sm font-medium" role="status">
          {label}
        </span>
      )}
      <Button
        variant="outline"
        size="sm"
        disabled={bulk.isPending}
        aria-busy={busy('publish') || undefined}
        onClick={() => {
          run({ kind: 'publish' });
        }}
      >
        {busy('publish') ? spinner : <EyeIcon aria-hidden="true" />}
        Publish
      </Button>
      <Button
        variant="outline"
        size="sm"
        disabled={bulk.isPending}
        aria-busy={busy('unpublish') || undefined}
        onClick={() => {
          run({ kind: 'unpublish' });
        }}
      >
        {busy('unpublish') ? spinner : <EyeOffIcon aria-hidden="true" />}
        Unpublish
      </Button>
      <Button
        variant="outline"
        size="sm"
        disabled={bulk.isPending}
        onClick={() => {
          setAdding(true);
        }}
      >
        <FolderPlusIcon aria-hidden="true" />
        Add to collection…
      </Button>
      {onClear !== undefined && (
        <Button variant="ghost" size="sm" disabled={bulk.isPending} onClick={onClear}>
          <XIcon aria-hidden="true" />
          Clear selection
        </Button>
      )}
      <ConfirmDialog
        open={adding}
        title="Add to a collection"
        icon={FolderPlusIcon}
        confirmLabel="Add"
        busy={busy('add')}
        confirmDisabled={collection === null}
        onCancel={() => {
          setAdding(false);
          setCollection(null);
        }}
        onConfirm={() => {
          if (collection !== null) {
            run({ kind: 'add', collectionId: collection.value }, collection.label);
          }
        }}
      >
        <p className="mb-3">
          Works already in the collection keep their place; the others follow its last member.
        </p>
        <CollectionPicker label="Collection" value={collection} onChange={setCollection} />
      </ConfirmDialog>
    </div>
  );
}
