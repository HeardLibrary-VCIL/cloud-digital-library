import type { ProbeResult } from '@aws-sdk/client-mediaconvert';
import type { WorkType } from '@cdl/db';
import { z } from 'zod';
import { PermanentError } from '../errors.js';

/**
 * What the probe step learns about a video or audio master (S16b, ADR 0033): MediaConvert's
 * `Probe` reads the container's header in S3 and reports its tracks. `mediaFacts` keeps what
 * the ladder, the limits and the staff UI need, recorded on the file set as `media`; the rest of
 * the response is dropped.
 */

/** The longest video or audio the workflow transcodes (the transcode task's timeout is 3 h). */
export const MAX_MEDIA_DURATION_MS = 6 * 60 * 60 * 1000;

export const VideoFacts = z.object({
  codec: z.string().nullable(),
  /** Coded size, before rotation and the sample aspect ratio. */
  width: z.int().min(1),
  height: z.int().min(1),
  /** Display size: rotated and with square pixels (what renditions scale from). */
  displayWidth: z.int().min(1),
  displayHeight: z.int().min(1),
  fps: z.number().nullable(),
  interlaced: z.boolean(),
  rotation: z.int(),
  bitDepth: z.int().nullable(),
});

export const AudioFacts = z.object({
  codec: z.string().nullable(),
  channels: z.int().min(1),
  sampleRate: z.int().nullable(),
});

/** The probe summary: `file_sets.media` and the input of the job settings. */
export const MediaFacts = z.object({
  container: z.string().nullable(),
  durationMs: z.int().min(1),
  bitRate: z.number().nullable(),
  video: VideoFacts.nullable(),
  audio: AudioFacts.nullable(),
  /** Audio tracks in the file; the job transcodes the first. */
  audioTracks: z.int().min(0),
  /** Whether the file carries 608/708 or WebVTT caption tracks (not passed through yet). */
  embeddedCaptions: z.boolean(),
});
export type VideoFacts = z.infer<typeof VideoFacts>;
export type AudioFacts = z.infer<typeof AudioFacts>;
export type MediaFacts = z.infer<typeof MediaFacts>;

const ratio = (
  r: { Numerator?: number | undefined; Denominator?: number | undefined } | undefined,
): number | null =>
  r?.Numerator !== undefined && r.Denominator !== undefined && r.Denominator > 0
    ? r.Numerator / r.Denominator
    : null;

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/** The summary of one Probe result; throws `media-unreadable` when it has no duration. */
export function mediaFacts(result: ProbeResult): MediaFacts {
  const container = result.Container;
  const tracks = container?.Tracks ?? [];
  const videoTrack = tracks.find((track) => track.TrackType === 'video');
  const audioTracks = tracks.filter((track) => track.TrackType === 'audio');
  const seconds = [container?.Duration, ...tracks.map((track) => track.Duration)].find(
    (value): value is number => value !== undefined && value > 0,
  );
  if (seconds === undefined) {
    throw new PermanentError('media-unreadable', 'the file has no duration MediaConvert can read');
  }

  let video: VideoFacts | null = null;
  const v = videoTrack?.VideoProperties;
  if (v !== undefined && (v.Width ?? 0) > 0 && (v.Height ?? 0) > 0) {
    const width = v.Width ?? 0;
    const height = v.Height ?? 0;
    const rotation = (((v.Rotation ?? v.CodecMetadata?.Rotation ?? 0) % 360) + 360) % 360;
    // Square pixels: the display aspect ratio if the file states one, else the sample's.
    const dar = ratio(v.DisplayAspectRatio ?? v.CodecMetadata?.DisplayAspectRatio);
    const sar = ratio(v.SampleAspectRatio ?? v.CodecMetadata?.SampleAspectRatio) ?? 1;
    const squareWidth = even(dar !== null ? height * dar : width * sar);
    const quarter = rotation === 90 || rotation === 270;
    const scan = v.CodecMetadata?.ScanType?.toLowerCase() ?? '';
    video = {
      codec: videoTrack?.Codec ?? null,
      width,
      height,
      displayWidth: quarter ? height : squareWidth,
      displayHeight: quarter ? squareWidth : height,
      fps: ratio(v.FrameRate),
      interlaced: scan !== '' && scan !== 'progressive',
      rotation,
      bitDepth: v.BitDepth ?? null,
    };
  }
  const a = audioTracks[0];
  const audio: AudioFacts | null =
    a !== undefined
      ? {
          codec: a.Codec ?? null,
          channels: Math.max(1, a.AudioProperties?.Channels ?? 2),
          sampleRate: a.AudioProperties?.SampleRate ?? null,
        }
      : null;
  return {
    container: container?.Format ?? null,
    durationMs: Math.round(seconds * 1000),
    bitRate: container?.BitRate ?? null,
    video,
    audio,
    audioTracks: audioTracks.length,
    embeddedCaptions: tracks.some(
      (track) => track.Codec === 'C608' || track.Codec === 'C708' || track.Codec === 'WEBVTT',
    ),
  };
}

/** Throws the `PermanentError` of a file the workflow will not transcode for a `workType` work. */
export function checkMediaLimits(facts: MediaFacts, workType: WorkType): void {
  if (facts.durationMs > MAX_MEDIA_DURATION_MS) {
    throw new PermanentError(
      'media-too-long',
      `the file runs ${formatDuration(facts.durationMs)}; the limit is ${formatDuration(MAX_MEDIA_DURATION_MS)}`,
    );
  }
  if (workType === 'video' && facts.video === null) {
    throw new PermanentError(
      'media-no-video',
      'the file has no video track; make it an audio work, or upload the video',
    );
  }
  if (workType === 'audio' && facts.audio === null) {
    throw new PermanentError('media-no-audio', 'the file has no audio track');
  }
}

/** `1:02:03` or `2:03`. */
export function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}
