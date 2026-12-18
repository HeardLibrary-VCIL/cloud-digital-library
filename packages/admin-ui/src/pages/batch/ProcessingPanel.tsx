import type { BatchDetail } from '../../api/client.js';
import { BATCH_BUSY } from '../../api/job-queries.js';
import { KeyValues } from '../../components/KeyValues.js';
import { formatDate } from '../../components/labels.js';
import { SectionCard } from '../../components/SectionCard.js';
import { StatusBadge } from '../../components/StatusBadge.js';
import { Progress, ProgressLabel } from '@/components/ui/progress';

const PROCESSING: readonly BatchDetail['status'][] = [
  'approved',
  'running',
  'completed',
  'completed_with_errors',
  'failed',
];

function outcome(batch: BatchDetail, failed: number): string {
  if (batch.status === 'completed') {
    return batch.rowCount === 1
      ? 'The file was ingested.'
      : `All ${batch.rowCount.toLocaleString('en-US')} files were ingested.`;
  }
  if (batch.status === 'failed') return 'The workflow failed; see the problems above.';
  return `${failed.toLocaleString('en-US')} of ${batch.rowCount.toLocaleString('en-US')} files failed; see the rows below.`;
}

/** Validation in progress, or the processing workflow's progress and outcome. */
export function ProcessingPanel({ batch }: { readonly batch: BatchDetail }) {
  if (batch.status === 'validating') {
    return (
      <div role="status" className="rounded-xl border bg-card px-5 py-4 shadow-xs">
        <StatusBadge tone="busy">Validating the sheet and files…</StatusBadge>
        <p className="mt-1 text-[13px] text-muted-foreground">
          Every row is checked against the profile and the uploaded files; this page updates by
          itself.
        </p>
      </div>
    );
  }
  if (!PROCESSING.includes(batch.status)) return null;

  const counts = batch.rowCounts;
  const completed = counts.completed ?? 0;
  const failed = counts.failed ?? 0;
  const running = counts.processing ?? 0;
  const done = completed + failed;
  const pending = Math.max(0, batch.rowCount - done - running);
  const percent = Math.round((done / Math.max(batch.rowCount, 1)) * 100);
  const finished = !BATCH_BUSY.includes(batch.status);
  const tone =
    batch.status === 'completed'
      ? 'success'
      : batch.status === 'completed_with_errors'
        ? 'warning'
        : 'error';

  return (
    <SectionCard
      title="Processing"
      description="Each file runs through mime → digest → exif → master copy → pyramid → finalize; every step retries and is idempotent."
    >
      <div className="grid gap-4">
        <Progress value={percent} className="gap-1.5 [&_[data-slot=progress-track]]:h-2">
          <ProgressLabel>Files processed</ProgressLabel>
          <span className="ml-auto text-sm text-muted-foreground tabular-nums">
            {done.toLocaleString('en-US')} of {batch.rowCount.toLocaleString('en-US')} files ·{' '}
            {failed.toLocaleString('en-US')} failed
          </span>
          {batch.approvedAt !== null && (
            <p className="order-last w-full text-[13px] text-muted-foreground">
              Started {formatDate(batch.approvedAt)} by {batch.approvedBy ?? 'unknown'}
            </p>
          )}
        </Progress>
        {finished && (
          <p>
            <StatusBadge tone={tone}>{outcome(batch, failed)}</StatusBadge>
          </p>
        )}
        <KeyValues
          items={[
            { label: 'Completed', value: completed.toLocaleString('en-US') },
            { label: 'Processing', value: running.toLocaleString('en-US') },
            { label: 'Pending', value: pending.toLocaleString('en-US') },
            { label: 'Failed', value: failed.toLocaleString('en-US') },
          ]}
        />
      </div>
    </SectionCard>
  );
}
