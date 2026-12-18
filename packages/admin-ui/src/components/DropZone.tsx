import { UploadIcon, type LucideIcon } from 'lucide-react';
import { useId, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** A file chosen for upload and the path it goes by: below a chosen or dropped folder, or its name. */
export interface PickedFile {
  readonly path: string;
  readonly file: File;
}

/** The files of a folder chosen with `<input webkitdirectory>`, keyed by their path below it. */
export function folderFiles(list: FileList | null): PickedFile[] {
  return [...(list ?? [])].map((file) => ({
    path: file.webkitRelativePath.split('/').slice(1).join('/') || file.name,
    file,
  }));
}

function fileOf(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => {
    entry.file(resolve, reject);
  });
}

/** Every entry of a directory (readEntries returns them in chunks, until an empty one). */
async function entriesOf(directory: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = directory.createReader();
  const all: FileSystemEntry[] = [];
  for (;;) {
    const chunk = await new Promise<FileSystemEntry[]>((resolve, reject) => {
      reader.readEntries(resolve, reject);
    });
    if (chunk.length === 0) return all;
    all.push(...chunk);
  }
}

async function walk(entry: FileSystemEntry, prefix: string): Promise<PickedFile[]> {
  if (entry.isFile) {
    return [{ path: `${prefix}${entry.name}`, file: await fileOf(entry as FileSystemFileEntry) }];
  }
  if (!entry.isDirectory) return [];
  const children = await entriesOf(entry as FileSystemDirectoryEntry);
  const nested = await Promise.all(children.map((child) => walk(child, `${prefix}${entry.name}/`)));
  return nested.flat();
}

/**
 * The files of a drop. A dropped folder contributes its files with paths below it, like the
 * folder picker; loose files keep their names. Without the entries API, only top-level files.
 */
export async function droppedFiles(transfer: DataTransfer): Promise<PickedFile[]> {
  // Entries must be taken while the drop event runs; the DataTransfer empties afterwards.
  const entries = [...transfer.items]
    .filter((item) => item.kind === 'file')
    .map((item) => item.webkitGetAsEntry() ?? null);
  if (entries.length === 0 || entries.some((entry) => entry === null)) {
    return [...transfer.files].map((file) => ({ path: file.name, file }));
  }
  const picked = await Promise.all(
    entries.map(async (entry) => {
      if (entry === null) return [];
      if (!entry.isDirectory) return walk(entry, '');
      const children = await entriesOf(entry as FileSystemDirectoryEntry);
      return (await Promise.all(children.map((child) => walk(child, '')))).flat();
    }),
  );
  return picked.flat();
}

/**
 * A dashed area that takes files and folders dropped on it, with its own pickers as `children`
 * (buttons that open hidden file inputs), so it also works from the keyboard. `onFiles` gets
 * the dropped files with their paths (see `droppedFiles`). For a single file, use <FileDrop>.
 */
export function DropZone({
  title,
  hint,
  icon: Icon = UploadIcon,
  disabled = false,
  onFiles,
  children,
  className,
}: {
  readonly title: ReactNode;
  readonly hint?: ReactNode;
  readonly icon?: LucideIcon;
  readonly disabled?: boolean;
  readonly onFiles: (files: PickedFile[]) => void;
  readonly children?: ReactNode;
  readonly className?: string;
}) {
  const titleId = useId();
  const [over, setOver] = useState(false);
  // dragenter/dragleave fire for every child; count them so hovering a button keeps the state.
  const depth = useRef(0);

  const accepts = (event: DragEvent) =>
    !disabled && [...event.dataTransfer.types].includes('Files');

  return (
    <div
      role="group"
      aria-labelledby={titleId}
      data-over={over || undefined}
      onDragEnter={(event) => {
        if (!accepts(event)) return;
        event.preventDefault();
        depth.current += 1;
        setOver(true);
      }}
      onDragOver={(event) => {
        if (!accepts(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={() => {
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setOver(false);
      }}
      onDrop={(event) => {
        depth.current = 0;
        setOver(false);
        if (!accepts(event)) return;
        event.preventDefault();
        void droppedFiles(event.dataTransfer).then((files) => {
          if (files.length > 0) onFiles(files);
        });
      }}
      className={cn(
        'grid content-center place-items-center gap-2 rounded-xl border-2 border-dashed px-6 py-7 text-center transition-colors',
        over ? 'border-primary bg-primary/5' : 'border-input bg-background',
        disabled && 'opacity-60',
        className,
      )}
    >
      <Icon aria-hidden="true" className="size-6 text-muted-foreground" />
      <p id={titleId} className="text-sm font-medium [overflow-wrap:anywhere] text-foreground">
        {title}
      </p>
      {hint !== undefined && <p className="text-[13px] text-muted-foreground">{hint}</p>}
      {children !== undefined && (
        <div className="mt-1 flex flex-wrap justify-center gap-2">{children}</div>
      )}
    </div>
  );
}
