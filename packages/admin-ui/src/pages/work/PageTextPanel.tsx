import type { FileSetPage } from '../../api/client.js';
import { usePageText } from '../../api/queries.js';
import { ProblemAlert } from '../../components/ProblemAlert.js';
import { SectionCard } from '../../components/SectionCard.js';
import { Skeleton } from '@/components/ui/skeleton';

const ENGINES: Readonly<Record<NonNullable<FileSetPage['textEngine']>, string>> = {
  'pdf:text-layer': "From the PDF's text layer",
  'textract:DetectDocumentText': 'Read by OCR (Amazon Textract)',
};

const count = (n: number, one: string) =>
  `${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`;

/**
 * The text of the PDF page on the stage (S16e, ADR 0036), under the viewer: what the PDF's text
 * layer or Textract read, so staff can check the OCR that page-text search will use.
 */
export function PageTextPanel({
  workId,
  fileSetId,
  seq,
  label,
  textEngine,
}: {
  readonly workId: string;
  readonly fileSetId: string;
  readonly seq: number;
  /** The page's label (`p. 3`, `iv`). */
  readonly label: string;
  readonly textEngine: FileSetPage['textEngine'];
}) {
  const text = usePageText(workId, fileSetId, seq, textEngine !== null);

  let description: string;
  let body;
  if (textEngine === null) {
    description = label;
    body = <p className="text-sm text-muted-foreground">No text was read from this page.</p>;
  } else if (text.isPending) {
    description = `${label} · ${ENGINES[textEngine]}`;
    body = (
      <div className="grid gap-2">
        <span role="status" className="sr-only">
          Loading the page text
        </span>
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    );
  } else if (text.isError) {
    description = `${label} · ${ENGINES[textEngine]}`;
    body = (
      <ProblemAlert
        error={text.error}
        header="The page text could not be loaded"
        onRetry={() => void text.refetch()}
      />
    );
  } else {
    const { words, confidence } = text.data;
    description = [
      label,
      ENGINES[text.data.engine],
      count(words.length, 'word'),
      ...(confidence !== null ? [`${String(Math.round(confidence))}% mean confidence`] : []),
    ].join(' · ');
    body =
      text.data.text === '' ? (
        <p className="text-sm text-muted-foreground">No text was found on this page.</p>
      ) : (
        <div
          // Scrolls, so it takes focus for keyboard users.
          tabIndex={0}
          role="region"
          aria-label={`Text of ${label}`}
          className="max-h-80 overflow-y-auto rounded-md bg-muted/40 px-3 py-2 text-sm leading-relaxed whitespace-pre-wrap outline-none focus-visible:ring-3 focus-visible:ring-ring/60"
        >
          {text.data.text}
        </div>
      );
  }

  return (
    <SectionCard title="Page text" description={description}>
      {body}
    </SectionCard>
  );
}
