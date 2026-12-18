import { upsertDerivative } from '@cdl/db';
import { captionsKey, framesPrefix, hlsPrefix } from '@cdl/iiif-image/pairtree';
import { isAvWorkType } from '../media.js';
import {
  audioBitrates,
  frameInterval,
  HLS_BASE_NAME,
  jobSettings,
  videoLadder,
} from './av/job-settings.js';
import { checkMediaLimits, mediaFacts } from './av/probe.js';
import type { MediaProber } from './av/prober.js';
import { StepEvent, type CollectResult, type ProbeResult } from './events.js';
import { parse, strip, type ProcessDeps } from './handlers.js';
import { runStep } from './run-step.js';

/**
 * The video and audio steps of ProcessFileSet (S16b, ADR 0033) around the state machine's
 * MediaConvert task:
 *
 *   probe (this file) → transcode (`.sync` MediaConvert job) → collect (this file)
 *     → video: poster (the pyramid function, `pyramid-handler.ts`) → finalize
 *
 * Probe records what the master holds and builds the job; collect records the stream and the
 * caption track as derivatives, copies the caption file next to the stream and lists the frame
 * captures for the poster.
 */

/** HLS playlists' media type (IANA-registered; dc-api-v2 writes `application/x-mpegurl`). */
export const HLS_MIME = 'application/vnd.apple.mpegurl';
export const WEBVTT_MIME = 'text/vtt';

export interface MediaBuckets {
  readonly mastersBucket: string;
  readonly mediaBucket: string;
  readonly derivativesBucket: string;
}

function avItem(event: unknown, deps: Pick<ProcessDeps, 'logger'>) {
  const parsed = parse(StepEvent, event, deps.logger);
  const item = strip(parsed);
  if (item.role !== 'A' || !isAvWorkType(item.workType)) {
    throw new Error('Streams are made for access files of video and audio works only');
  }
  return { parsed, item, workType: item.workType };
}

export async function handleProbe(
  deps: Pick<ProcessDeps, 'db' | 'logger'> &
    MediaBuckets & { readonly prober: MediaProber; readonly stage: string },
  event: unknown,
): Promise<ProbeResult> {
  const { parsed, item, workType } = avItem(event, deps);
  const master = parsed.results.master;
  if (master === undefined) throw new Error('The probe step needs the master result');
  const { output } = await runStep(
    deps.db,
    item.fileSetId,
    'probe',
    async () => {
      const input = `s3://${deps.mastersBucket}/${master.key}`;
      const media = mediaFacts(await deps.prober.probe(input));
      deps.logger?.info('Probed', { media });
      checkMediaLimits(media, workType);
      const settings = jobSettings(media, {
        input,
        hls: `s3://${deps.mediaBucket}/${hlsPrefix(item.fileSetId)}`,
        frames: `s3://${deps.derivativesBucket}/${framesPrefix(item.fileSetId)}`,
      });
      return {
        media,
        settings: settings as Record<string, unknown>,
        // Finds the job among the account's (the Default queue is shared).
        userMetadata: { cdlStage: deps.stage, fileSetId: item.fileSetId, batchId: item.batchId },
      };
    },
    deps.logger,
  );
  return output;
}

const FRAME_NUMBER = /\.(\d+)\.jpg$/;

export async function handleCollect(
  deps: ProcessDeps & Omit<MediaBuckets, 'mastersBucket'>,
  event: unknown,
): Promise<CollectResult> {
  const { parsed, item } = avItem(event, deps);
  const { probe, transcode } = parsed.results;
  if (probe === undefined || transcode === undefined) {
    throw new Error('The collect step needs the probe and transcode results');
  }
  const { output } = await runStep(
    deps.db,
    item.fileSetId,
    'transcode',
    async () => {
      const { media } = probe;
      const details = transcode.outputGroups.flatMap((group) => group.OutputDetails);
      const longest = Math.max(0, ...details.map((d) => d.DurationInMs ?? 0));
      const durationMs = longest > 0 ? Math.round(longest) : media.durationMs;
      const ladder =
        media.video !== null
          ? videoLadder(media.video.displayWidth, media.video.displayHeight)
          : [];
      const renditions =
        media.video !== null
          ? ladder
          : audioBitrates(media.audio?.channels ?? 2).map((bitrate) => ({ bitrate }));
      const top = ladder[0];

      const hls = {
        key: `${hlsPrefix(item.fileSetId)}${HLS_BASE_NAME}.m3u8`,
        width: top?.width ?? null,
        height: top?.height ?? null,
        durationMs,
      };
      await upsertDerivative(deps.db, {
        fileSetId: item.fileSetId,
        kind: 'hls',
        key: hls.key,
        mime: HLS_MIME,
        width: hls.width,
        height: hls.height,
        durationMs,
        status: 'complete',
        attributes: { jobId: transcode.jobId, renditions },
      });

      const captions: CollectResult['captions'] = [];
      if (item.captions !== undefined) {
        const { language } = item.captions;
        const key = captionsKey(item.fileSetId, language);
        await deps.store.copy(
          { bucket: deps.ingestBucket, key: item.captions.key, etag: item.captions.etag },
          { bucket: deps.mediaBucket, key },
          { contentType: `${WEBVTT_MIME}; charset=utf-8`, metadata: {} },
        );
        await upsertDerivative(deps.db, {
          fileSetId: item.fileSetId,
          kind: 'captions',
          language,
          key,
          mime: WEBVTT_MIME,
          status: 'complete',
          attributes: { source: 'sidecar' },
        });
        captions.push({ language, key });
      }

      const interval = frameInterval(media.durationMs) * 1000;
      const frames =
        media.video === null
          ? []
          : (await deps.store.list(deps.derivativesBucket, framesPrefix(item.fileSetId))).flatMap(
              (key) => {
                const number = FRAME_NUMBER.exec(key)?.[1];
                return number !== undefined ? [{ key, atMs: Number(number) * interval }] : [];
              },
            );
      deps.logger?.info('Stream collected', {
        jobId: transcode.jobId,
        durationMs,
        captions: captions.length,
        frames: frames.length,
      });
      return { hls, captions, frames };
    },
    deps.logger,
  );
  return output;
}
