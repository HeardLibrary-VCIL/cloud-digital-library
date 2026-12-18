import { ImageIcon } from 'lucide-react';
import { useState } from 'react';
import { thumbnailUrl } from '../viewer/ImageViewer.js';
import { cn } from '@/lib/utils';

/**
 * A file set's IIIF thumbnail (cropped to the box), or a placeholder when there is no image
 * yet or it fails to load. `alt` is empty for decorative thumbnails next to a visible title.
 */
export function Thumbnail({
  fileSetId,
  alt = '',
  size = 120,
  className,
}: {
  readonly fileSetId: string | null | undefined;
  readonly alt?: string;
  /** Longest side requested from the image server, in pixels. */
  readonly size?: number;
  readonly className?: string;
}) {
  const [failed, setFailed] = useState(false);
  const box = cn('size-10 shrink-0 rounded-md ring-1 ring-border', className);
  if (fileSetId === null || fileSetId === undefined || failed) {
    return (
      <span
        role={alt === '' ? undefined : 'img'}
        aria-label={alt === '' ? undefined : alt}
        className={cn(box, 'grid place-items-center bg-secondary text-muted-foreground')}
      >
        <ImageIcon aria-hidden="true" className="size-4" />
      </span>
    );
  }
  return (
    <img
      src={thumbnailUrl(fileSetId, size)}
      alt={alt}
      loading="lazy"
      onError={() => {
        setFailed(true);
      }}
      className={cn(box, 'max-w-none object-cover')}
    />
  );
}
