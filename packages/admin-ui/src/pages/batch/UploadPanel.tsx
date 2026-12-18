import { useQueryClient } from '@tanstack/react-query';
import {
  FileSpreadsheetIcon,
  FolderIcon,
  FolderUpIcon,
  ImageIcon,
  Loader2Icon,
  UploadIcon,
} from 'lucide-react';
import { useImperativeHandle, useRef, useState, type Ref } from 'react';
import type { BatchDetail } from '../../api/client.js';
import { jobKeys, useRequestUploads, type UploadFile } from '../../api/job-queries.js';
import { runLimited } from '../../api/upload.js';
import { useNotify, useUploader } from '../../app/context.js';
import { DataTable } from '../../components/DataTable.js';
import { DropZone, folderFiles, type PickedFile } from '../../components/DropZone.js';
import { FileDrop } from '../../components/FileDrop.js';
import { formatBytes } from '../../components/labels.js';
import { ProblemAlert } from '../../components/ProblemAlert.js';
import { SectionCard } from '../../components/SectionCard.js';
import { StatusBadge } from '../../components/StatusBadge.js';
import { SheetSamples } from './SheetSamples.js';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Progress, ProgressLabel } from '@/components/ui/progress';

/** The API signs at most this many files per request. */
const FILES_PER_REQUEST = 100;
const PARALLEL_UPLOADS = 4;

type Progress = Readonly<Record<string, { loaded: number; state: 'uploading' | 'done' }>>;

/** What the page can ask of the panel: open the sheet picker ("Upload corrected sheet"). */
export interface UploadPanelHandle {
  readonly chooseSheet: () => void;
}

function contentTypeOf(file: File): string {
  return file.type === '' ? 'application/octet-stream' : file.type;
}

function plural(count: number, one: string): string {
  return `${count.toLocaleString('en-US')} ${one}${count === 1 ? '' : 's'}`;
}

/** "about 20 s left", from the bytes sent so far and the time it took. */
function remaining(sent: number, total: number, startedAt: number | null): string | null {
  if (startedAt === null || sent === 0 || sent >= total) return null;
  const elapsed = (Date.now() - startedAt) / 1000;
  if (elapsed < 1) return null;
  const seconds = Math.ceil(((total - sent) / sent) * elapsed);
  return seconds < 90
    ? `about ${String(seconds)} s left`
    : `about ${String(Math.round(seconds / 60))} min left`;
}

/** Choosing (or dropping) the sheet and files, and uploading them with presigned URLs. */
export function UploadPanel({
  batch,
  onUploadingChange,
  ref,
}: {
  readonly batch: BatchDetail;
  readonly onUploadingChange: (uploading: boolean) => void;
  readonly ref?: Ref<UploadPanelHandle>;
}) {
  const requestUploads = useRequestUploads(batch.id);
  const uploader = useUploader();
  const notify = useNotify();
  const queryClient = useQueryClient();
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [sheet, setSheet] = useState<File | null>(null);
  const [files, setFiles] = useState<PickedFile[]>([]);
  const [progress, setProgress] = useState<Progress>({});
  const [uploading, setUploadingState] = useState(false);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [error, setError] = useState<unknown>(null);

  useImperativeHandle(ref, () => ({
    chooseSheet: () => {
      panel.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      // FileDrop's input is labelled by its button; it is the panel's only CSV input.
      panel.current?.querySelector<HTMLInputElement>('input[type="file"][accept^=".csv"]')?.click();
    },
  }));

  const setUploading = (value: boolean) => {
    setUploadingState(value);
    onUploadingChange(value);
  };

  const addFiles = (picked: readonly PickedFile[]) => {
    setFiles((current) => {
      const byPath = new Map(current.map((p) => [p.path, p]));
      for (const p of picked) byPath.set(p.path, p);
      return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
    });
  };

  const upload = async () => {
    setUploading(true);
    setStartedAt(Date.now());
    setError(null);
    setProgress({});
    const mark = (path: string, loaded: number, state: 'uploading' | 'done') => {
      setProgress((current) => ({ ...current, [path]: { loaded, state } }));
    };
    try {
      const groups: PickedFile[][] = [];
      for (let start = 0; start < files.length; start += FILES_PER_REQUEST) {
        groups.push(files.slice(start, start + FILES_PER_REQUEST));
      }
      if (groups.length === 0) groups.push([]);
      for (const [index, group] of groups.entries()) {
        const withSheet = index === 0 ? sheet : null;
        if (withSheet === null && group.length === 0) continue;
        const described: UploadFile[] = group.map(({ path, file }) => ({
          path,
          contentType: contentTypeOf(file),
          size: file.size,
        }));
        const urls = await requestUploads({
          ...(withSheet !== null ? { sheetSize: withSheet.size } : {}),
          files: described,
        });
        const byPath = new Map(group.map((p) => [p.path, p.file]));
        const tasks: (() => Promise<void>)[] = [];
        if (urls.sheet !== null && withSheet !== null) {
          const target = urls.sheet;
          tasks.push(async () => {
            await uploader(target, withSheet, (loaded) => {
              mark('sheet', loaded, 'uploading');
            });
            mark('sheet', withSheet.size, 'done');
          });
        }
        for (const target of urls.files) {
          const file = byPath.get(target.path);
          if (file === undefined) continue;
          tasks.push(async () => {
            await uploader(target, file, (loaded) => {
              mark(target.path, loaded, 'uploading');
            });
            mark(target.path, file.size, 'done');
          });
        }
        await runLimited(tasks, PARALLEL_UPLOADS);
      }
      notify({
        type: 'success',
        content: `Uploaded ${sheet !== null ? 'the sheet and ' : ''}${plural(files.length, 'file')}. Validate the batch next.`,
      });
      setSheet(null);
      setFiles([]);
      setProgress({});
    } catch (caught) {
      setError(caught);
    } finally {
      setUploading(false);
      setStartedAt(null);
      await queryClient.invalidateQueries({ queryKey: jobKeys.batch(batch.id) });
    }
  };

  const total = files.reduce((sum, p) => sum + p.file.size, 0) + (sheet?.size ?? 0);
  const sent = Object.values(progress).reduce((sum, p) => sum + p.loaded, 0);
  const percent = total === 0 ? 0 : Math.min(100, Math.round((sent / total) * 100));
  const left = remaining(sent, total, startedAt);
  const count = files.length + (sheet !== null ? 1 : 0);
  const chosenParts = [
    sheet !== null ? 'the sheet' : undefined,
    files.length > 0 ? plural(files.length, 'file') : undefined,
  ].filter((part) => part !== undefined);
  const joined = chosenParts.join(' and ');
  const chosen = `${joined.charAt(0).toUpperCase()}${joined.slice(1)}`;

  return (
    <div ref={panel} className="scroll-mt-6">
      <SectionCard
        title="Sheet and files"
        description="One row per file: work_accession_number, file_accession_number, filename, role (A or P) and the MODS columns. Choose files one by one or as a folder; their paths below the folder are the filename column’s values."
      >
        <div className="grid gap-5">
          {batch.status === 'valid' && (
            <Alert variant="info">
              <AlertDescription>
                This batch is valid. Uploading again replaces files, so it must be validated again.
              </AlertDescription>
            </Alert>
          )}
          <div className="grid gap-4 md:grid-cols-2">
            <FileDrop
              file={sheet}
              onFileChange={setSheet}
              accept=".csv,text/csv"
              icon={FileSpreadsheetIcon}
              title="Drop the sheet here"
              hint="CSV, UTF-8, at most 5,000 rows"
              buttonLabel={sheet !== null ? 'Replace sheet' : 'Choose sheet'}
              removeLabel="Remove the sheet"
              disabled={uploading}
            />
            <DropZone
              icon={FolderUpIcon}
              title="Drop the files or a folder here"
              hint="Images (TIFF, JPEG, PNG, WebP, GIF, AVIF, JPEG 2000), video, audio, PDFs and WebVTT captions; any preservation files"
              disabled={uploading}
              onFiles={addFiles}
            >
              <Button
                variant="outline"
                size="sm"
                disabled={uploading}
                onClick={() => filesInput.current?.click()}
              >
                <ImageIcon aria-hidden="true" />
                Choose files
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={uploading}
                onClick={() => folderInput.current?.click()}
              >
                <FolderIcon aria-hidden="true" />
                Choose folder
              </Button>
              <input
                ref={filesInput}
                type="file"
                multiple
                hidden
                aria-label="Choose files"
                onChange={(event) => {
                  addFiles(
                    [...(event.currentTarget.files ?? [])].map((file) => ({
                      path: file.name,
                      file,
                    })),
                  );
                  event.currentTarget.value = '';
                }}
              />
              <input
                ref={folderInput}
                type="file"
                multiple
                hidden
                aria-label="Folder of files"
                {...{ webkitdirectory: '' }}
                onChange={(event) => {
                  addFiles(folderFiles(event.currentTarget.files));
                  event.currentTarget.value = '';
                }}
              />
            </DropZone>
          </div>
          <SheetSamples />
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-secondary px-4 py-2.5">
            <p className="text-sm text-muted-foreground">
              {count === 0
                ? 'Choose or drop the sheet, the files, or both.'
                : `${chosen} chosen · ${formatBytes(total)}`}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {files.length > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={uploading}
                  onClick={() => {
                    setFiles([]);
                  }}
                >
                  Clear files
                </Button>
              )}
              <Button
                disabled={uploading || count === 0}
                aria-busy={uploading || undefined}
                onClick={() => void upload()}
              >
                {uploading ? (
                  <Loader2Icon aria-hidden="true" className="animate-spin" />
                ) : (
                  <UploadIcon aria-hidden="true" />
                )}
                Upload
              </Button>
            </div>
          </div>
          {uploading && (
            <Progress value={percent} className="gap-1.5 [&_[data-slot=progress-track]]:h-2">
              <ProgressLabel>Uploading {joined}</ProgressLabel>
              <span className="ml-auto text-sm text-muted-foreground tabular-nums">
                {formatBytes(sent)} of {formatBytes(total)}
                {left !== null && ` · ${left}`}
              </span>
              <p className="order-last w-full text-[13px] text-muted-foreground">
                Files go straight to storage with presigned URLs, {PARALLEL_UPLOADS} at a time.
              </p>
            </Progress>
          )}
          {files.length > 0 && (
            <div className="grid gap-2">
              <DataTable<PickedFile>
                label="Chosen files"
                className="rounded-lg shadow-none"
                items={files}
                getRowId={(p) => p.path}
                columns={[
                  {
                    id: 'path',
                    header: 'Path (filename column)',
                    cell: (p) => (
                      <span className="flex items-center gap-2">
                        <ImageIcon
                          aria-hidden="true"
                          className="size-4 shrink-0 text-muted-foreground"
                        />
                        <span className="font-mono text-[13px] [overflow-wrap:anywhere]">
                          {p.path}
                        </span>
                      </span>
                    ),
                  },
                  {
                    id: 'size',
                    header: 'Size',
                    className: 'whitespace-nowrap',
                    cell: (p) => formatBytes(p.file.size),
                  },
                  {
                    id: 'type',
                    header: 'Type',
                    className: 'hidden sm:table-cell',
                    cell: (p) => (
                      <span className="text-muted-foreground">{contentTypeOf(p.file)}</span>
                    ),
                  },
                  {
                    id: 'state',
                    header: 'Upload',
                    className: 'w-44',
                    cell: (p) => (
                      <FileProgress picked={p} state={progress[p.path]} uploading={uploading} />
                    ),
                  },
                ]}
              />
            </div>
          )}
          {error !== null && <ProblemAlert error={error} header="The upload did not finish" />}
        </div>
      </SectionCard>
    </div>
  );
}

function FileProgress({
  picked,
  state,
  uploading,
}: {
  readonly picked: PickedFile;
  readonly state: Progress[string] | undefined;
  readonly uploading: boolean;
}) {
  if (state?.state === 'done') return <StatusBadge tone="success">Uploaded</StatusBadge>;
  if (state === undefined) {
    return <span className="text-muted-foreground">{uploading ? 'Queued' : 'Not sent yet'}</span>;
  }
  const percent = Math.floor((state.loaded / Math.max(picked.file.size, 1)) * 100);
  return (
    <Progress
      value={percent}
      aria-label={`Uploading ${picked.path}`}
      className="flex-nowrap items-center gap-2 [&_[data-slot=progress-track]]:h-1.5"
    >
      <span className="order-last w-10 shrink-0 text-right text-[13px] whitespace-nowrap text-muted-foreground tabular-nums">
        {percent}%
      </span>
    </Progress>
  );
}
