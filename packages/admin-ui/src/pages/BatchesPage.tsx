import { Loader2Icon, PlusIcon, UploadIcon } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import type { Batch } from '../api/client.js';
import { useBatchList, useCreateBatch } from '../api/job-queries.js';
import { useBreadcrumbs, useCan } from '../app/context.js';
import { TextLink } from '../components/ButtonLink.js';
import { useCursorPages } from '../components/cursor-pages.js';
import { DataTable } from '../components/DataTable.js';
import { EmptyState } from '../components/EmptyState.js';
import { FormField, Input } from '../components/form.js';
import { BatchStatusLabel } from '../components/job-labels.js';
import { formatDate } from '../components/labels.js';
import { PageHeader } from '../components/PageHeader.js';
import { ProblemAlert } from '../components/ProblemAlert.js';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog';

export function batchTitle(batch: Pick<Batch, 'id' | 'label'>): string {
  return batch.label ?? `Batch ${batch.id.slice(-8)}`;
}

/** Ingest batches, newest first; editors create new ones here. */
export function BatchesPage() {
  useBreadcrumbs([{ text: 'Batches', href: '/batches' }]);
  const pages = useCursorPages();
  const list = useBatchList(pages.cursor);
  const canEdit = useCan('editor');
  const [creating, setCreating] = useState(false);
  // A new key per opening starts the dialog empty, without the last attempt's label or error.
  const [opened, setOpened] = useState(0);

  const openCreate = () => {
    setOpened((count) => count + 1);
    setCreating(true);
  };

  return (
    <div className="grid gap-5">
      <PageHeader
        title="Batches"
        description="Ingest a sheet of works with their files (images, video, audio, PDFs): upload, validate, approve."
        actions={
          canEdit ? (
            <Button onClick={openCreate}>
              <PlusIcon aria-hidden="true" />
              Create batch
            </Button>
          ) : undefined
        }
      />
      <DataTable<Batch>
        label="Batches"
        items={list.data?.items}
        getRowId={(b) => b.id}
        loading={list.isPending || (list.isFetching && list.isPlaceholderData)}
        loadingText="Loading batches"
        error={list.isError ? list.error : undefined}
        onRetry={() => void list.refetch()}
        pagination={{ pages, nextCursor: list.data?.nextCursor }}
        empty={
          <EmptyState
            icon={UploadIcon}
            title="No batches yet"
            description="A batch ingests a sheet of works with their files: images, video, audio or PDFs."
            {...(canEdit
              ? {
                  action: (
                    <Button variant="outline" onClick={openCreate}>
                      <PlusIcon aria-hidden="true" />
                      Create a batch
                    </Button>
                  ),
                }
              : {})}
          />
        }
        columns={[
          {
            id: 'label',
            header: 'Batch',
            className: 'min-w-48 whitespace-normal',
            cell: (b) => <TextLink to={`/batches/${b.id}`}>{batchTitle(b)}</TextLink>,
          },
          { id: 'status', header: 'Status', cell: (b) => <BatchStatusLabel value={b.status} /> },
          {
            id: 'rows',
            header: 'Rows',
            className: 'tabular-nums',
            cell: (b) => b.rowCount.toLocaleString('en-US'),
          },
          {
            id: 'errors',
            header: 'With errors',
            className: 'tabular-nums',
            cell: (b) =>
              b.errorCount > 0 ? (
                <span className="font-semibold text-destructive">
                  {b.errorCount.toLocaleString('en-US')}
                </span>
              ) : (
                '0'
              ),
          },
          {
            id: 'by',
            header: 'Created by',
            className: 'hidden md:table-cell',
            cell: (b) => b.createdBy ?? '—',
          },
          {
            id: 'created',
            header: 'Created',
            className: 'text-right whitespace-nowrap',
            cell: (b) => <span className="text-muted-foreground">{formatDate(b.createdAt)}</span>,
          },
        ]}
      />
      <CreateBatchDialog
        key={opened}
        open={creating}
        onClose={() => {
          setCreating(false);
        }}
      />
    </div>
  );
}

/** Names a new batch (optional) and opens it. */
function CreateBatchDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const create = useCreateBatch();
  const [label, setLabel] = useState('');
  const submit = () => {
    if (create.isPending) return;
    create.mutate(label.trim() === '' ? null : label.trim(), {
      onSuccess: (batch) => {
        onClose();
        void navigate(`/batches/${batch.id}`);
      },
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !create.isPending) onClose();
      }}
    >
      <DialogContent className="gap-0 p-6 shadow-2xl sm:max-w-[440px]" showCloseButton={false}>
        <form
          className="grid gap-6"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="grid size-9 shrink-0 place-items-center rounded-full bg-primary/10 text-primary-text"
            >
              <UploadIcon className="size-4.5" />
            </span>
            <div className="grid min-w-0 flex-1 gap-3">
              <div className="grid gap-1">
                <DialogTitle className="font-heading text-lg leading-snug font-semibold">
                  Create batch
                </DialogTitle>
                <DialogDescription>
                  Next you upload the sheet and its files, then validate and approve.
                </DialogDescription>
              </div>
              <FormField label="Label" description="Optional: what the batch contains.">
                {(control) => (
                  <Input
                    {...control}
                    autoFocus
                    value={label}
                    placeholder="e.g. Box 7: Colorado photochroms"
                    onChange={(event) => {
                      setLabel(event.target.value);
                    }}
                  />
                )}
              </FormField>
              {create.isError && (
                <ProblemAlert error={create.error} header="The batch was not created" />
              )}
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <DialogClose
              render={<Button type="button" variant="ghost" disabled={create.isPending} />}
            >
              Cancel
            </DialogClose>
            <Button
              type="submit"
              disabled={create.isPending}
              aria-busy={create.isPending || undefined}
            >
              {create.isPending && <Loader2Icon aria-hidden="true" className="animate-spin" />}
              Create
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
