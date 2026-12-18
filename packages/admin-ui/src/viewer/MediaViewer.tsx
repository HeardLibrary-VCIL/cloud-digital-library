import { AudioLinesIcon, ChevronLeftIcon, ChevronRightIcon, CircleAlertIcon } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** HLS's media type, which browsers that play HLS themselves say they can play. */
export const HLS_TYPE = 'application/vnd.apple.mpegurl';

const TOOL =
  'text-viewer-foreground hover:bg-viewer-foreground/10 hover:text-viewer-foreground dark:hover:bg-viewer-foreground/10';

/** A caption track the stage serves: its language and same-origin path. */
export interface CaptionTrack {
  readonly language: string;
  readonly path: string;
}

/** `en` → `English`; the tag itself when the browser does not know it. */
function languageName(tag: string): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(tag) ?? tag;
  } catch {
    return tag;
  }
}

/**
 * The player for one video or audio file set (S16c, ADR 0035), in the image viewer's dark frame:
 * the browser's own controls on the file set's HLS stream (same origin, `/media/*`), its poster,
 * and its caption tracks. Browsers that play HLS themselves (Safari, recent Chrome) get the stream
 * as it is; elsewhere hls.js (light build) loads with the first stream and feeds the element
 * through Media Source Extensions. Audio plays in a video
 * element too, so its captions show.
 */
export function MediaViewer({
  kind,
  stream,
  poster,
  captions,
  label,
  title,
  meta,
  onPrevious,
  onNext,
  footer,
}: {
  kind: 'video' | 'audio';
  /** Same-origin path of the HLS main playlist. */
  stream: string;
  /** The poster's image URL (a video's own image). */
  poster?: string | undefined;
  captions: readonly CaptionTrack[];
  /** Names the player for assistive technology ("Video: …"). */
  label: string;
  title?: ReactNode;
  meta?: ReactNode;
  /** Previous/next item; a button is disabled when its handler is missing. */
  onPrevious?: (() => void) | undefined;
  onNext?: (() => void) | undefined;
  footer?: ReactNode;
}) {
  const element = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  const paged = onPrevious !== undefined || onNext !== undefined;

  useEffect(() => {
    const video = element.current;
    if (video === null) return undefined;
    setFailed(false);
    let cancelled = false;
    let player: { destroy: () => void } | undefined;
    if (video.canPlayType(HLS_TYPE) !== '') {
      video.src = stream;
    } else {
      import('hls.js/light').then(
        ({ default: Hls }) => {
          if (cancelled) return;
          if (!Hls.isSupported()) {
            setFailed(true);
            return;
          }
          const hls = new Hls();
          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (data.fatal) setFailed(true);
          });
          hls.loadSource(stream);
          hls.attachMedia(video);
          player = hls;
        },
        () => {
          if (!cancelled) setFailed(true);
        },
      );
    }
    return () => {
      cancelled = true;
      player?.destroy();
      video.removeAttribute('src');
      video.load();
    };
  }, [stream]);

  const sound = kind === 'audio';
  return (
    <div className="overflow-hidden rounded-xl bg-viewer font-sans text-viewer-foreground ring-1 ring-border">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-viewer-foreground/10 px-3 py-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
          {title !== undefined && <span className="truncate text-sm font-medium">{title}</span>}
          {meta !== undefined && (
            <span className="truncate text-xs text-viewer-foreground/70">{meta}</span>
          )}
        </div>
        {paged && (
          <div className="ml-auto flex items-center gap-1">
            <Button
              variant="ghost"
              size="icon-sm"
              className={TOOL}
              aria-label="Previous item"
              disabled={onPrevious === undefined}
              onClick={onPrevious}
            >
              <ChevronLeftIcon aria-hidden="true" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              className={TOOL}
              aria-label="Next item"
              disabled={onNext === undefined}
              onClick={onNext}
            >
              <ChevronRightIcon aria-hidden="true" />
            </Button>
          </div>
        )}
      </div>
      <div className="relative grid h-[min(62vh,560px)] min-h-80 w-full place-items-center">
        {sound && (
          <AudioLinesIcon aria-hidden="true" className="size-16 text-viewer-foreground/30" />
        )}
        <video
          ref={element}
          controls
          playsInline
          preload="metadata"
          poster={poster}
          aria-label={`${sound ? 'Audio' : 'Video'}: ${label}`}
          data-testid="media-viewer"
          onError={() => {
            // A stream the element cannot decode; not the reset when the viewer unmounts.
            if (element.current?.src !== '') setFailed(true);
          }}
          className={cn('absolute inset-0 size-full', sound ? 'bg-transparent' : 'bg-black')}
        >
          {captions.map((track) => (
            <track
              key={track.path}
              kind="captions"
              src={track.path}
              srcLang={track.language}
              label={`Captions (${languageName(track.language)})`}
            />
          ))}
        </video>
        {failed && (
          <div
            role="alert"
            className="absolute inset-0 grid place-content-center justify-items-center gap-2 bg-viewer p-6 text-center"
          >
            <CircleAlertIcon aria-hidden="true" className="size-6 text-viewer-foreground/70" />
            <p className="text-sm font-medium">This stream could not be played.</p>
            <p className="text-[13px] text-viewer-foreground/70">
              Try again in a minute, or in another browser.
            </p>
          </div>
        )}
      </div>
      {footer !== undefined && (
        <div className="border-t border-viewer-foreground/10 px-3 py-3">{footer}</div>
      )}
    </div>
  );
}
