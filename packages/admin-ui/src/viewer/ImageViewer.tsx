import {
  ChevronLeftIcon,
  ChevronRightIcon,
  ImageOffIcon,
  MaximizeIcon,
  RotateCwIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from 'lucide-react';
import OpenSeadragon from 'openseadragon';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { IIIF_IMAGE_BASE } from '../config.js';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** The IIIF Image API `info.json` of a file set's pyramid (same origin, ADR 0014). */
export function infoJsonUrl(fileSetId: string): string {
  return `${IIIF_IMAGE_BASE}/${fileSetId}/info.json`;
}

/** A IIIF image request for a thumbnail that fits in `size`×`size` pixels. */
export function thumbnailUrl(fileSetId: string, size = 120): string {
  return `${IIIF_IMAGE_BASE}/${fileSetId}/full/!${String(size)},${String(size)}/0/default.jpg`;
}

const TOOL =
  'text-viewer-foreground hover:bg-viewer-foreground/10 hover:text-viewer-foreground dark:hover:bg-viewer-foreground/10';

/**
 * Deep-zoom viewer for one file set: OpenSeadragon (the engine inside Clover and Mirador) on
 * the stage's IIIF Image API. Public IIIF manifests (S7) cover only public works, and staff
 * also view private and unpublished ones (ADR 0024). The chrome is ours, not OpenSeadragon's
 * image buttons: a dark frame with the image's `title` and `meta`, optional previous/next,
 * labelled zoom, fit and rotate buttons and the zoom level; `footer` goes under the stage
 * (the page strip). The navigator mini-map sits in the stage's corner.
 */
export function ImageViewer({
  fileSetId,
  label,
  title,
  meta,
  onPrevious,
  onNext,
  footer,
}: {
  fileSetId: string;
  /** Names the image for assistive technology ("Zoomable image: …"). */
  label: string;
  title?: ReactNode;
  meta?: ReactNode;
  /** Previous/next image; a button is disabled when its handler is missing. */
  onPrevious?: (() => void) | undefined;
  onNext?: (() => void) | undefined;
  footer?: ReactNode;
}) {
  const container = useRef<HTMLDivElement>(null);
  const viewer = useRef<OpenSeadragon.Viewer | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [zoomLevel, setZoomLevel] = useState<number | undefined>();
  const paged = onPrevious !== undefined || onNext !== undefined;

  useEffect(() => {
    if (container.current === null) return undefined;
    setFailed(false);
    setZoomLevel(undefined);
    const instance = OpenSeadragon({
      element: container.current,
      tileSources: infoJsonUrl(fileSetId),
      showNavigationControl: false,
      showNavigator: true,
      navigatorPosition: 'BOTTOM_RIGHT',
      navigatorAutoFade: false,
      // The WebGL drawer leaves the mini-map blank in Chrome; the canvas one draws it.
      navigatorDrawer: 'canvas',
      navigatorBackground: 'rgba(0, 0, 0, 0.5)',
      navigatorSizeRatio: 0.16,
      navigatorBorderColor: 'rgba(255, 255, 255, 0.25)',
      navigatorDisplayRegionColor: '#7fb7c9',
      crossOriginPolicy: false,
      visibilityRatio: 0.5,
      gestureSettingsMouse: { clickToZoom: false },
    });
    // The zoom level shown is image pixels per screen pixel (100% = actual size).
    const track = (zoom: number) => {
      setZoomLevel(Math.round(instance.viewport.viewportToImageZoom(zoom) * 100));
    };
    instance.addHandler('open', () => {
      track(instance.viewport.getZoom(true));
    });
    instance.addHandler('zoom', (event) => {
      track(event.zoom);
    });
    instance.addHandler('open-failed', () => {
      setFailed(true);
    });
    viewer.current = instance;
    return () => {
      instance.destroy();
      viewer.current = undefined;
    };
  }, [fileSetId]);

  const zoom = (factor: number) => {
    viewer.current?.viewport.zoomBy(factor);
    viewer.current?.viewport.applyConstraints();
  };

  return (
    <div className="overflow-hidden rounded-xl bg-viewer font-sans text-viewer-foreground ring-1 ring-border">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-viewer-foreground/10 px-3 py-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
          {title !== undefined && <span className="truncate text-sm font-medium">{title}</span>}
          {meta !== undefined && (
            <span className="truncate text-xs text-viewer-foreground/70">{meta}</span>
          )}
        </div>
        <div className="ml-auto flex items-center gap-1">
          {paged && (
            <>
              <Button
                variant="ghost"
                size="icon-sm"
                className={TOOL}
                aria-label="Previous image"
                disabled={onPrevious === undefined}
                onClick={onPrevious}
              >
                <ChevronLeftIcon aria-hidden="true" />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                className={TOOL}
                aria-label="Next image"
                disabled={onNext === undefined}
                onClick={onNext}
              >
                <ChevronRightIcon aria-hidden="true" />
              </Button>
              <span aria-hidden="true" className="mx-1 h-4 w-px bg-viewer-foreground/15" />
            </>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            className={cn(TOOL, 'bg-viewer-foreground/5')}
            aria-label="Zoom out"
            onClick={() => {
              zoom(1 / 1.5);
            }}
          >
            <ZoomOutIcon aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className={cn(TOOL, 'bg-viewer-foreground/5')}
            aria-label="Zoom in"
            onClick={() => {
              zoom(1.5);
            }}
          >
            <ZoomInIcon aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className={cn(TOOL, 'bg-viewer-foreground/5')}
            aria-label="Fit to view"
            onClick={() => {
              viewer.current?.viewport.goHome();
            }}
          >
            <MaximizeIcon aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className={cn(TOOL, 'bg-viewer-foreground/5')}
            aria-label="Rotate 90° clockwise"
            onClick={() => {
              const viewport = viewer.current?.viewport;
              viewport?.setRotation((viewport.getRotation() + 90) % 360);
            }}
          >
            <RotateCwIcon aria-hidden="true" />
          </Button>
          <span className="ml-1 min-w-12 rounded-md bg-viewer-foreground/10 px-2 py-1 text-center text-xs tabular-nums">
            <span className="sr-only">Zoom level </span>
            {zoomLevel === undefined ? '—' : `${String(zoomLevel)}%`}
          </span>
        </div>
      </div>
      <div className="relative">
        <div
          ref={container}
          role="img"
          aria-label={`Zoomable image: ${label}`}
          data-testid="image-viewer"
          className="h-[min(62vh,560px)] min-h-80 w-full"
        />
        {failed && (
          <div
            role="alert"
            className="absolute inset-0 grid place-content-center justify-items-center gap-2 p-6 text-center"
          >
            <ImageOffIcon aria-hidden="true" className="size-6 text-viewer-foreground/70" />
            <p className="text-sm font-medium">The image service could not open this image.</p>
            <p className="text-[13px] text-viewer-foreground/70">
              Its pyramid may still be processing; try again in a minute.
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
