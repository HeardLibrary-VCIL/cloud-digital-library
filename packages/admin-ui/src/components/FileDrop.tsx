import { FileIcon, UploadIcon, XIcon, type LucideIcon } from 'lucide-react';
import { useId, useState, type DragEvent } from 'react';
import { buttonVariants } from '@/components/ui/button';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { formatBytes } from './labels.js';

function accepts(file: File, accept: string): boolean {
  const name = file.name.toLowerCase();
  return accept
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .some((part) =>
      part.startsWith('.')
        ? name.endsWith(part)
        : part.endsWith('/*')
          ? file.type.startsWith(part.slice(0, -1))
          : file.type === part,
    );
}

/**
 * A drop zone for one file (an edited CSV sheet): drop it on the dashed area or use the
 * `buttonLabel` button, which labels the hidden file input (so `getByLabelText` finds it). The
 * chosen file shows with its size and a Remove button; a dropped file `accept` refuses shows
 * an error instead.
 */
export function FileDrop({
  file,
  onFileChange,
  accept,
  title,
  hint,
  buttonLabel,
  removeLabel = 'Remove file',
  icon: Icon = UploadIcon,
  disabled = false,
  className,
}: {
  readonly file: File | null;
  readonly onFileChange: (file: File | null) => void;
  /** As the input's `accept`: extensions and MIME types, comma-separated. */
  readonly accept: string;
  readonly title: string;
  readonly hint?: string;
  readonly buttonLabel: string;
  readonly removeLabel?: string;
  readonly icon?: LucideIcon;
  readonly disabled?: boolean;
  readonly className?: string;
}) {
  const id = useId();
  const [over, setOver] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);

  const choose = (chosen: File | undefined) => {
    if (chosen === undefined) return;
    if (!accepts(chosen, accept)) {
      setRefused(chosen.name);
      return;
    }
    setRefused(null);
    onFileChange(chosen);
  };
  const onDrag = (event: DragEvent) => {
    if (disabled || !event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    setOver(event.type !== 'dragleave');
  };

  return (
    <div
      onDragEnter={onDrag}
      onDragOver={onDrag}
      onDragLeave={onDrag}
      onDrop={(event) => {
        if (disabled) return;
        event.preventDefault();
        setOver(false);
        choose(event.dataTransfer.files[0]);
      }}
      className={cn(
        'grid place-items-center gap-2 rounded-xl border-2 border-dashed px-6 py-7 text-center transition-colors',
        over ? 'border-primary bg-primary/5' : 'border-input bg-background',
        className,
      )}
    >
      <Icon aria-hidden="true" className="size-6 text-muted-foreground" />
      <p className="text-sm font-medium text-foreground">{title}</p>
      {hint !== undefined && <p className="text-[13px] text-muted-foreground">{hint}</p>}
      <label
        className={cn(
          buttonVariants({ variant: 'outline', size: 'sm' }),
          'mt-1 has-[:focus-visible]:border-ring has-[:focus-visible]:ring-3 has-[:focus-visible]:ring-ring/50',
          disabled && 'pointer-events-none opacity-50',
        )}
      >
        <input
          id={id}
          type="file"
          accept={accept}
          disabled={disabled}
          className="sr-only"
          onChange={(event) => {
            choose(event.target.files?.[0]);
            event.target.value = '';
          }}
        />
        {buttonLabel}
      </label>
      {file !== null && (
        <div className="mt-1 flex max-w-full items-center gap-2 rounded-md border bg-card py-1 pr-1 pl-2.5 text-sm shadow-xs">
          <FileIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate font-medium text-foreground">{file.name}</span>
          <span className="shrink-0 text-[13px] text-muted-foreground">
            {formatBytes(file.size)}
          </span>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={removeLabel}
            disabled={disabled}
            onClick={() => {
              onFileChange(null);
            }}
          >
            <XIcon aria-hidden="true" />
          </Button>
        </div>
      )}
      {refused !== null && (
        <p role="alert" className="text-[13px] text-destructive">
          {refused} is not a {accept.split(',')[0]} file.
        </p>
      )}
    </div>
  );
}
