import type {
  BatchStatus,
  Export,
  ImportRowStatus,
  Issue,
  MetadataImport,
  RowStatus,
} from '../api/client.js';
import { StatusBadge, type StatusTone } from './StatusBadge.js';

/** Status labels of batches, their rows, exports and imports (slice S9). */

type Look = readonly [StatusTone, string];

const BATCH: Record<BatchStatus, Look> = {
  created: ['neutral', 'Waiting for uploads'],
  validating: ['busy', 'Validating'],
  invalid: ['error', 'Invalid'],
  valid: ['success', 'Valid'],
  approved: ['busy', 'Approved'],
  running: ['busy', 'Processing'],
  completed: ['success', 'Completed'],
  completed_with_errors: ['warning', 'Completed with errors'],
  failed: ['error', 'Failed'],
};

const ROW: Record<RowStatus, Look> = {
  pending: ['neutral', 'Pending'],
  valid: ['success', 'Valid'],
  invalid: ['error', 'Invalid'],
  processing: ['busy', 'Processing'],
  completed: ['success', 'Completed'],
  failed: ['error', 'Failed'],
};

const EXPORT: Record<Export['status'], Look> = {
  queued: ['neutral', 'Queued'],
  running: ['busy', 'Exporting'],
  completed: ['success', 'Ready'],
  failed: ['error', 'Failed'],
};

const IMPORT: Record<MetadataImport['status'], Look> = {
  created: ['neutral', 'Waiting for the sheet'],
  validating: ['busy', 'Checking rows'],
  invalid: ['error', 'Invalid: nothing changed'],
  applying: ['busy', 'Updating works'],
  completed: ['success', 'Completed'],
  completed_with_errors: ['warning', 'Completed with errors'],
  failed: ['error', 'Failed'],
};

const IMPORT_ROW: Record<ImportRowStatus, Look> = {
  valid: ['info', 'Will change'],
  unchanged: ['neutral', 'Unchanged'],
  invalid: ['error', 'Invalid'],
  updated: ['success', 'Updated'],
  failed: ['error', 'Failed'],
};

function Label({ look }: { look: Look }) {
  return <StatusBadge tone={look[0]}>{look[1]}</StatusBadge>;
}

/** The words of a batch status, without the icon. */
export const batchStatusText = (value: BatchStatus): string => BATCH[value][1];

export const BatchStatusLabel = ({ value }: { value: BatchStatus }) => (
  <Label look={BATCH[value]} />
);
export const RowStatusLabel = ({ value }: { value: RowStatus }) => <Label look={ROW[value]} />;
export const ExportStatusLabel = ({ value }: { value: Export['status'] }) => (
  <Label look={EXPORT[value]} />
);
export const ImportStatusLabel = ({ value }: { value: MetadataImport['status'] }) => (
  <Label look={IMPORT[value]} />
);
export const ImportRowStatusLabel = ({ value }: { value: ImportRowStatus }) => (
  <Label look={IMPORT_ROW[value]} />
);

/** `name.role, repeat 2: must be a three-letter MARC relator code` */
export function describeIssue(issue: Issue): string {
  const where = [
    issue.column,
    issue.repeat !== undefined ? `repeat ${String(issue.repeat)}` : undefined,
  ]
    .filter((part) => part !== undefined)
    .join(', ');
  return where === '' ? issue.message : `${where}: ${issue.message}`;
}

/** The issues of a row, one per line. */
export function IssueList({ issues }: { issues: readonly Issue[] }) {
  if (issues.length === 0) return <>—</>;
  return (
    <ul className="m-0 list-disc ps-[1.2em]">
      {issues.map((issue, index) => (
        <li key={index}>
          {describeIssue(issue)} <code>{issue.code}</code>
        </li>
      ))}
    </ul>
  );
}
