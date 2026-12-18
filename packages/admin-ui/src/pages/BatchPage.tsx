import {
  CheckIcon,
  CircleCheckIcon,
  CircleXIcon,
  Loader2Icon,
  RefreshCwIcon,
  UploadIcon,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { useParams } from 'react-router';
import type { BatchDetail } from '../api/client.js';
import { useApproveBatch, useBatch, useValidateBatch } from '../api/job-queries.js';
import { useAllCollections } from '../api/queries.js';
import { useBreadcrumbs, useCan, useNotify } from '../app/context.js';
import { BulkActions } from '../components/BulkActions.js';
import { CollectionPicker } from '../components/CollectionPicker.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import type { Option } from '../components/form.js';
import { BatchStatusLabel, describeIssue } from '../components/job-labels.js';
import { formatDate } from '../components/labels.js';
import { KeyValues } from '../components/KeyValues.js';
import { PageHeader } from '../components/PageHeader.js';
import { describeError, ProblemAlert } from '../components/ProblemAlert.js';
import { SectionCard } from '../components/SectionCard.js';
import { batchTitle } from './BatchesPage.js';
import { BatchSteps } from './batch/BatchSteps.js';
import { ProcessingPanel } from './batch/ProcessingPanel.js';
import { RowsPanel } from './batch/RowsPanel.js';
import { UploadPanel, type UploadPanelHandle } from './batch/UploadPanel.js';
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Skeleton } from '@/components/ui/skeleton';

/** Statuses in which uploads and validation are still possible (ADR 0023). */
const OPEN: readonly BatchDetail['status'][] = ['created', 'invalid', 'valid'];
/** Statuses after processing: the batch's works can be published or collected in bulk. */
const FINISHED: readonly BatchDetail['status'][] = ['completed', 'completed_with_errors', 'failed'];

/** A date among the summary's count figures: regular text size. */
const FACT = 'block font-sans text-sm font-normal';

function plural(count: number, one: string): string {
  return `${count.toLocaleString('en-US')} ${one}${count === 1 ? '' : 's'}`;
}

/** One batch: upload, validate, read the errors, approve, watch it process. */
export function BatchPage() {
  const { id = '' } = useParams();
  const query = useBatch(id);
  const canEdit = useCan('editor');
  const notify = useNotify();
  const validate = useValidateBatch(id);
  const approve = useApproveBatch(id);
  const [confirming, setConfirming] = useState(false);
  const [publishOnCompletion, setPublishOnCompletion] = useState(false);
  // Pre-ticked: the approver sees the price and unticks it for silent films or music.
  const [transcribe, setTranscribe] = useState(true);
  const [collection, setCollection] = useState<Option | null>(null);
  const [uploading, setUploading] = useState(false);
  const uploadPanel = useRef<UploadPanelHandle>(null);
  const batch = query.data?.batch;
  useBreadcrumbs([
    { text: 'Batches', href: '/batches' },
    { text: batch ? batchTitle(batch) : 'Batch', href: `/batches/${id}` },
  ]);

  if (query.isPending) {
    return (
      <div role="status" aria-label="Loading the batch" className="grid gap-5">
        <Skeleton className="h-9 w-2/3 max-w-lg" />
        <Skeleton className="h-5 w-1/3 max-w-xs" />
        <Skeleton className="h-40 w-full rounded-xl" />
      </div>
    );
  }
  if (query.isError || batch === undefined) {
    return (
      <ProblemAlert
        error={query.error}
        header="The batch could not be loaded"
        onRetry={() => void query.refetch()}
      />
    );
  }
  const open = OPEN.includes(batch.status);
  const finished = FINISHED.includes(batch.status);
  const actionError = validate.error ?? approve.error;
  const publishId = `approve-publish-${batch.id}`;
  const transcribeId = `approve-transcribe-${batch.id}`;

  return (
    <div className="grid gap-5">
      <PageHeader
        title={batchTitle(batch)}
        meta={[
          <BatchStatusLabel key="status" value={batch.status} />,
          `Created ${formatDate(batch.createdAt)} by ${batch.createdBy ?? 'unknown'}`,
        ]}
        actions={
          canEdit && open ? (
            <>
              <Button
                variant="outline"
                disabled={validate.isPending || uploading}
                aria-busy={validate.isPending || undefined}
                onClick={() => {
                  approve.reset();
                  validate.mutate();
                }}
              >
                {validate.isPending ? (
                  <Loader2Icon aria-hidden="true" className="animate-spin" />
                ) : (
                  <RefreshCwIcon aria-hidden="true" />
                )}
                {batch.status === 'created' ? 'Validate' : 'Validate again'}
              </Button>
              <Button
                disabled={batch.status !== 'valid' || uploading}
                onClick={() => {
                  setConfirming(true);
                }}
              >
                <CheckIcon aria-hidden="true" />
                Approve and ingest
              </Button>
            </>
          ) : canEdit && finished ? (
            <BulkActions selection={{ batchId: batch.id }} label="All works of the batch:" />
          ) : undefined
        }
      >
        <BatchSteps status={batch.status} />
      </PageHeader>
      {actionError !== null && (
        <ProblemAlert
          error={actionError}
          header="The batch could not be changed"
          onRetry={() => void query.refetch()}
        />
      )}
      {batch.status === 'invalid' && (
        <Alert variant="destructive" className="max-sm:has-data-[slot=alert-action]:pr-4">
          <CircleXIcon aria-hidden="true" />
          <AlertTitle>
            {batch.errorCount > 0
              ? `Fix ${plural(batch.errorCount, 'row')} before approving`
              : 'Fix the sheet before approving'}
          </AlertTitle>
          <AlertDescription>
            No works are created from an invalid sheet. Correct the sheet, upload it again (files
            you already sent stay), then <b>Validate again</b>.
          </AlertDescription>
          {canEdit && (
            <AlertAction className="max-sm:static max-sm:col-start-2 max-sm:mt-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  uploadPanel.current?.chooseSheet();
                }}
              >
                <UploadIcon aria-hidden="true" />
                Upload corrected sheet
              </Button>
            </AlertAction>
          )}
        </Alert>
      )}
      {batch.issues.length > 0 && (
        <Alert variant="destructive">
          <CircleXIcon aria-hidden="true" />
          <AlertTitle>Problems with the sheet</AlertTitle>
          <AlertDescription>
            <ul className="grid gap-1">
              {batch.issues.map((issue, index) => (
                <li key={index}>
                  {describeIssue(issue)}{' '}
                  <code className="text-[13px] text-muted-foreground">{issue.code}</code>
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      {batch.status === 'valid' && (
        <Alert variant="success">
          <CircleCheckIcon aria-hidden="true" />
          <AlertTitle>The batch is valid</AlertTitle>
          <AlertDescription>
            All {plural(batch.rowCount, 'row')} passed validation. Approving creates the works and
            starts processing their files.
          </AlertDescription>
        </Alert>
      )}
      <ProcessingPanel batch={batch} />
      {batch.validatedAt !== null && (
        <SectionCard title="Summary">
          <KeyValues
            big
            items={[
              { label: 'Rows', value: batch.rowCount.toLocaleString('en-US') },
              { label: 'Valid', value: batch.okCount.toLocaleString('en-US') },
              { label: 'With errors', value: batch.errorCount.toLocaleString('en-US') },
              batch.approvedAt !== null
                ? {
                    label: 'Approved',
                    value: (
                      <span className={FACT}>
                        {formatDate(batch.approvedAt)}
                        <span className="block text-muted-foreground">
                          by {batch.approvedBy ?? 'unknown'}
                        </span>
                      </span>
                    ),
                  }
                : {
                    label: 'Validated',
                    value: <span className={FACT}>{formatDate(batch.validatedAt)}</span>,
                  },
              ...(batch.approvedAt !== null
                ? [
                    {
                      label: 'Transcription',
                      value: (
                        <span className={FACT}>{batch.processing.transcribe ? 'On' : 'Off'}</span>
                      ),
                    },
                    {
                      label: 'When a work is done',
                      value: <CompletionOptions batch={batch} />,
                    },
                  ]
                : []),
            ]}
          />
        </SectionCard>
      )}
      {canEdit && open && (
        <UploadPanel ref={uploadPanel} batch={batch} onUploadingChange={setUploading} />
      )}
      <RowsPanel key={batch.status} batch={batch} />
      <ConfirmDialog
        open={confirming}
        title={`Approve and ingest ${plural(batch.rowCount, 'file')}?`}
        icon={CheckIcon}
        confirmLabel="Approve"
        busy={approve.isPending}
        onCancel={() => {
          setConfirming(false);
        }}
        onConfirm={() => {
          validate.reset();
          const options = {
            publishOnCompletion,
            processing: { transcribe },
            ...(collection !== null ? { collectionId: collection.value } : {}),
          };
          approve.mutate(
            { etag: query.data.etag, options },
            {
              onSuccess: () => {
                setConfirming(false);
                notify({ type: 'success', content: 'Approved: processing has started.' });
              },
              onError: (error) => {
                setConfirming(false);
                notify({ type: 'error', content: describeError(error) });
              },
            },
          );
        }}
      >
        <p>
          This creates {plural(batch.rowCount, 'file set')} and their works, then copies masters and
          builds image pyramids. It cannot be undone from this screen.
        </p>
        <p className="mt-3 mb-1 font-medium text-foreground">Processing</p>
        <div className="flex items-start gap-2.5">
          <Checkbox
            id={transcribeId}
            className="mt-0.5"
            checked={transcribe}
            onCheckedChange={setTranscribe}
          />
          <label htmlFor={transcribeId} className="text-foreground">
            Transcribe speech in video and audio
            <span className="block text-muted-foreground">
              Amazon Transcribe, about $0.36 per hour of audio. Adds search inside the recordings.
              Untick for silent films and music. Image files are not affected.
            </span>
          </label>
        </div>
        <p className="mt-3 mb-1 font-medium text-foreground">When a work&apos;s files are done</p>
        <div className="grid gap-3">
          <div className="flex items-start gap-2.5">
            <Checkbox
              id={publishId}
              className="mt-0.5"
              checked={publishOnCompletion}
              onCheckedChange={setPublishOnCompletion}
            />
            <label htmlFor={publishId} className="text-foreground">
              Publish it
              <span className="block text-muted-foreground">
                Otherwise new works arrive unpublished. Works with a failed file stay unpublished.
              </span>
            </label>
          </div>
          <CollectionPicker
            label="Add it to a collection (optional)"
            value={collection}
            onChange={setCollection}
          />
        </div>
      </ConfirmDialog>
    </div>
  );
}

/** The completion options the batch was approved with (ADR 0044). */
function CompletionOptions({ batch }: { batch: BatchDetail }) {
  const collections = useAllCollections(batch.collectionId !== null);
  const title =
    batch.collectionId === null
      ? undefined
      : (collections.data?.find((c) => c.id === batch.collectionId)?.title ?? 'a collection');
  const parts = [
    batch.publishOnCompletion ? 'published' : 'left unpublished',
    ...(title !== undefined ? [`added to ${title}`] : []),
  ];
  return <span className={FACT}>{`It is ${parts.join(' and ')}`}</span>;
}
