import { FileDownIcon, ImageIcon } from 'lucide-react';
import { useState } from 'react';
import type { FileSet, FileSetPage } from '../../api/client.js';
import { useFileSets, usePdfPages } from '../../api/queries.js';
import { EmptyState } from '../../components/EmptyState.js';
import { formatDuration } from '../../components/labels.js';
import { ProblemAlert } from '../../components/ProblemAlert.js';
import { Thumbnail } from '../../components/Thumbnail.js';
import { ImageViewer, thumbnailUrl } from '../../viewer/ImageViewer.js';
import { MediaViewer } from '../../viewer/MediaViewer.js';
import { PageTextPanel } from './PageTextPanel.js';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

/** One image on the stage: an image file set, or a page of a PDF or multi-page TIFF (S16d, S16h). */
interface View {
  /** The IIIF image: the file set's, or the page's own. */
  readonly id: string;
  readonly fileSet: FileSet;
  /** The page's label (`p. 3`, `iv`) when the view is a page of a PDF or multi-page TIFF. */
  readonly page: string | undefined;
  /** The page's number and where its text came from (S16e), for a page of a PDF. */
  readonly text?: { readonly seq: number; readonly engine: FileSetPage['textEngine'] };
  readonly width: number | null;
  readonly height: number | null;
}

/** A video or audio file set with a finished stream plays; a video's own image is its poster. */
const isStream = (f: FileSet) =>
  (f.mediaKind === 'video' || f.mediaKind === 'audio') && f.delivery.hls !== undefined;

/** Whether a file set is shown page by page: a PDF, or a TIFF of several pages (S16h). */
const isPaged = (fileSet: FileSet) =>
  fileSet.mediaKind === 'pdf' || (fileSet.mediaKind === 'image' && fileSet.pageCount !== null);

/**
 * The access files to show, in display order: images as they are, paged files (PDFs and
 * multi-page TIFFs) page by page, and video and audio files with a finished stream.
 */
function viewsOf(fileSets: readonly FileSet[], pages: ReadonlyMap<string, readonly View[]>) {
  return fileSets.flatMap((fileSet): View[] => {
    if (fileSet.role !== 'A') return [];
    if (isPaged(fileSet)) return [...(pages.get(fileSet.id) ?? [])];
    return fileSet.hasImage || isStream(fileSet)
      ? [
          {
            id: fileSet.id,
            fileSet,
            page: undefined,
            width: fileSet.width,
            height: fileSet.height,
          },
        ]
      : [];
  });
}

/**
 * The Viewer tab: deep zoom on each access file that has an image pyramid and on every page of
 * each PDF and multi-page TIFF, and a player for each video or audio file with a finished
 * stream, in display order, with previous/next and a strip when the work has more than one. A
 * PDF's view links to its download copy, and shows the page's text under the stage (S16e).
 */
function ViewerTabContent({ workId }: { workId: string }) {
  const fileSets = useFileSets(workId);
  const pagedIds = (fileSets.data ?? [])
    .filter((f) => f.role === 'A' && isPaged(f) && f.status === 'complete')
    .map((f) => f.id);
  const pdfPages = usePdfPages(workId, pagedIds);
  const [selected, setSelected] = useState<string | undefined>();

  if (fileSets.isPending || (pagedIds.length > 0 && pdfPages.isPending)) {
    return (
      <div className="grid gap-2">
        <span role="status" className="sr-only">
          Loading images
        </span>
        <Skeleton className="h-[min(62vh,560px)] min-h-80 w-full rounded-xl" />
      </div>
    );
  }
  const error = fileSets.error ?? pdfPages.error;
  if (error !== null) {
    return (
      <ProblemAlert
        error={error}
        header="The images could not be loaded"
        onRetry={() => {
          void fileSets.refetch();
          pdfPages.refetch();
        }}
      />
    );
  }

  const pageViews = new Map(
    (fileSets.data ?? []).map((fileSet) => [
      fileSet.id,
      (pdfPages.pages.get(fileSet.id) ?? [])
        .filter((page) => page.status === 'complete')
        .map((page) => ({
          id: page.id,
          fileSet,
          page: page.label ?? `p. ${String(page.seq)}`,
          // Only a PDF's pages have text (S16e); a multi-page TIFF's have none yet.
          ...(fileSet.mediaKind === 'pdf'
            ? { text: { seq: page.seq, engine: page.textEngine } }
            : {}),
          width: page.width,
          height: page.height,
        })),
    ]),
  );
  const views = viewsOf(fileSets.data ?? [], pageViews);
  const index = Math.max(
    0,
    views.findIndex((v) => v.id === selected),
  );
  const current = views[index];

  if (current === undefined) {
    return (
      <div className="rounded-xl border bg-card font-sans shadow-xs">
        <EmptyState
          icon={ImageIcon}
          title="This work has no images yet"
          description="Access files show here once their image pyramids, or a PDF's pages, are built after ingest."
        />
      </div>
    );
  }

  const fileSetName = current.fileSet.label ?? current.fileSet.accessionNumber;
  const name = current.page !== undefined ? `${fileSetName}, ${current.page}` : fileSetName;
  const count = views.length;
  const show = (at: number) => {
    setSelected(views[at]?.id);
  };
  const dims =
    current.width !== null && current.height !== null
      ? ` · ${String(current.width)}×${String(current.height)}`
      : '';
  const download = current.fileSet.delivery.download;
  const pages = current.fileSet.pageCount;

  const turns =
    count > 1
      ? {
          onPrevious:
            index > 0
              ? () => {
                  show(index - 1);
                }
              : undefined,
          onNext:
            index < count - 1
              ? () => {
                  show(index + 1);
                }
              : undefined,
          footer: (
            <ul aria-label="Images" className="m-0 flex list-none gap-2 overflow-x-auto p-0 pb-1">
              {views.map((view, at) => {
                const active = at === index;
                const viewName =
                  view.page !== undefined
                    ? `${view.fileSet.label ?? view.fileSet.accessionNumber}, ${view.page}`
                    : (view.fileSet.label ?? view.fileSet.accessionNumber);
                return (
                  <li key={view.id} className="shrink-0">
                    <button
                      type="button"
                      aria-label={`${viewName} (${String(at + 1)} of ${String(count)})`}
                      aria-current={active ? 'true' : undefined}
                      onClick={() => {
                        show(at);
                      }}
                      className="group grid w-16 cursor-pointer justify-items-center gap-1 rounded-md outline-none focus-visible:ring-3 focus-visible:ring-ring/60"
                    >
                      <Thumbnail
                        fileSetId={
                          view.page !== undefined || view.fileSet.hasImage ? view.id : null
                        }
                        size={120}
                        className={cn(
                          'h-20 w-16 rounded ring-0 transition-opacity',
                          active
                            ? 'ring-2 ring-viewer-foreground'
                            : 'opacity-60 group-hover:opacity-100',
                        )}
                      />
                      <span className="max-w-16 truncate text-[11px] text-viewer-foreground/70 tabular-nums">
                        {view.page ?? at + 1}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ),
        }
      : {};

  const { fileSet } = current;
  const { hls } = fileSet.delivery;
  if (isStream(fileSet) && hls !== undefined) {
    const running = fileSet.durationMs !== null ? ` · ${formatDuration(fileSet.durationMs)}` : '';
    const video = fileSet.mediaKind === 'video';
    return (
      <MediaViewer
        kind={video ? 'video' : 'audio'}
        stream={hls}
        poster={fileSet.hasImage ? thumbnailUrl(fileSet.id, 1600) : undefined}
        captions={fileSet.delivery.captions}
        label={name}
        title={`${String(index + 1)} / ${String(count)} · ${name}`}
        meta={`${fileSet.accessionNumber}${running}${video ? dims : ''} · HLS`}
        {...turns}
      />
    );
  }
  const viewer = (
    <ImageViewer
      fileSetId={current.id}
      label={name}
      title={`${String(index + 1)} / ${String(count)} · ${name}`}
      meta={
        <>
          {`${current.fileSet.accessionNumber}${pages !== null ? ` · ${current.fileSet.mediaKind === 'pdf' ? 'PDF' : 'TIFF'}, ${String(pages)} pages` : ''}${dims} · IIIF Image API 3`}
          {download !== undefined && (
            <>
              {' · '}
              <a
                href={download}
                download
                className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-viewer-foreground"
              >
                <FileDownIcon aria-hidden="true" className="size-3" />
                Download PDF
              </a>
            </>
          )}
        </>
      }
      {...turns}
    />
  );
  if (current.page === undefined || current.text === undefined) return viewer;
  return (
    <div className="grid gap-4">
      {viewer}
      <PageTextPanel
        workId={workId}
        fileSetId={current.fileSet.id}
        seq={current.text.seq}
        label={current.page}
        textEngine={current.text.engine}
      />
    </div>
  );
}

/** Viewer tab of the work editor (see ViewerTabContent). */
export function ViewerTab(props: { workId: string }) {
  return (
    <div className="pt-2">
      <ViewerTabContent {...props} />
    </div>
  );
}
