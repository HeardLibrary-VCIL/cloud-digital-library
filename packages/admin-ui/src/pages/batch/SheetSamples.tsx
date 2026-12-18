import { FileDownIcon } from 'lucide-react';

/**
 * Sample ingest sheets (one per kind of work, every column, and a column guide), bundled with the
 * UI from `public/templates/`: public-domain example records, served like the UI's own files.
 * `packages/ingest/test/sheet-templates.test.ts` validates each one, so they cannot drift.
 */
export const SHEET_SAMPLES = [
  { file: 'ingest-sheet-images.csv', label: 'Images' },
  { file: 'ingest-sheet-video-audio.csv', label: 'Video and audio' },
  { file: 'ingest-sheet-documents.csv', label: 'Documents (PDF)' },
  { file: 'ingest-sheet-all-columns.csv', label: 'All columns' },
  { file: 'ingest-sheet-guide.md', label: 'Column guide' },
] as const;

export const SHEET_SAMPLES_PATH = '/templates/';

/** Download links to the sample sheets and the column guide. */
export function SheetSamples() {
  return (
    <nav aria-label="Sample sheets" className="text-sm text-muted-foreground">
      <span>Start from a sample sheet: </span>
      <ul className="inline">
        {SHEET_SAMPLES.map(({ file, label }, index) => (
          <li key={file} className="inline">
            {index > 0 && ' · '}
            <a
              href={`${SHEET_SAMPLES_PATH}${file}`}
              download={file}
              className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-4 decoration-input hover:decoration-foreground focus-visible:rounded-sm focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              <FileDownIcon aria-hidden="true" className="size-3.5" />
              {label}
            </a>
          </li>
        ))}
      </ul>
      <span>. Every kind of work uses the same columns; the guide explains them.</span>
    </nav>
  );
}
