import type {
  AudioDescription,
  JobSettings,
  Output,
  VideoDescription,
} from '@aws-sdk/client-mediaconvert';
import type { MediaFacts } from './probe.js';

/**
 * The MediaConvert job of a video or audio access file (S16b, ADR 0033), as plain data: the
 * probe step builds it from the probe summary and the state machine's `.sync` task submits it
 * unchanged. One job writes
 *
 *   - an HLS ladder (6-second TS segments) to `media/<pt>/hls/index.m3u8` and its renditions;
 *     video: 1080p if the source has it, 720p, and 480p (never upscaled; smaller sources get one
 *     rendition at their own size); audio: AAC at 128 and 64 kbit/s;
 *   - for video, up to ten JPEG frame captures spread over the first 90 % of the running time
 *     to `work/<pt>/frames/` in the derivatives bucket, from which the poster is chosen.
 */

export interface JobDestinations {
  /** `s3://` URL of the master. */
  readonly input: string;
  /** `s3://` URL prefix of the HLS output, ending in `/` (the media bucket's `hlsPrefix`). */
  readonly hls: string;
  /** `s3://` URL prefix of the frame captures, ending in `/` (`framesPrefix`). */
  readonly frames: string;
}

/** Base name of the HLS main playlist (`index.m3u8`) and of every rendition's files. */
export const HLS_BASE_NAME = 'index';
/** Base name of frame captures: `frame.0000000.jpg`, `frame.0000001.jpg`, ... */
export const FRAME_BASE_NAME = 'frame';
/** Frame captures per video at most. */
export const MAX_FRAMES = 10;
/** HLS segment length, seconds. */
export const SEGMENT_SECONDS = 6;

/** One rung of the video ladder: the short edge, in pixels, and the bitrate cap. */
interface Rung {
  readonly shortEdge: number;
  readonly maxBitrate: number;
}

/** The smallest rung: every video gets it, at its own size if that is smaller. */
const SMALLEST: Rung = { shortEdge: 480, maxBitrate: 1_500_000 };

/** The video ladder (QVBR, H.264 High), largest first. */
export const VIDEO_LADDER: readonly Rung[] = [
  { shortEdge: 1080, maxBitrate: 6_000_000 },
  { shortEdge: 720, maxBitrate: 3_500_000 },
  SMALLEST,
];

/** Audio-only renditions, bits per second. */
export const AUDIO_BITRATES: readonly number[] = [128_000, 64_000];

export interface Rendition {
  readonly width: number;
  readonly height: number;
  readonly maxBitrate: number;
  /** `_720p`: the output's name modifier, so its playlist is `index_720p.m3u8`. */
  readonly name: string;
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/**
 * The renditions of a `width` × `height` (display size) video: every rung at or below the
 * source's short edge, and always one of at most 480p, at the source's own size when it is
 * smaller than that.
 */
export function videoLadder(width: number, height: number): Rendition[] {
  const short = Math.min(width, height);
  const rungs = VIDEO_LADDER.filter((rung) => rung.shortEdge <= short);
  if (rungs.length === 0) rungs.push({ ...SMALLEST, shortEdge: even(short) });
  return rungs.map((rung) => {
    const scale = rung.shortEdge / short;
    const w = even(width * scale);
    const h = even(height * scale);
    return { width: w, height: h, maxBitrate: rung.maxBitrate, name: `_${Math.min(w, h)}p` };
  });
}

/** Seconds between frame captures: at most `MAX_FRAMES` over the running time, at least 1. */
export function frameInterval(durationMs: number): number {
  return Math.max(1, Math.ceil(durationMs / 1000 / MAX_FRAMES));
}

/** Mono AAC needs no more than 64 kbit/s. */
const MONO_MAX_BITRATE = 64_000;

/** The audio-only renditions of a source with `channels` channels (one for mono). */
export function audioBitrates(channels: number): number[] {
  const capped = AUDIO_BITRATES.map((b) => (channels < 2 ? Math.min(b, MONO_MAX_BITRATE) : b));
  return [...new Set(capped)];
}

function aac(bitrate: number, channels: number): AudioDescription {
  const mono = channels < 2;
  return {
    AudioSourceName: 'Audio Selector 1',
    CodecSettings: {
      Codec: 'AAC',
      AacSettings: {
        Bitrate: mono ? Math.min(bitrate, MONO_MAX_BITRATE) : bitrate,
        CodingMode: mono ? 'CODING_MODE_1_0' : 'CODING_MODE_2_0',
        SampleRate: 48_000,
        RateControlMode: 'CBR',
      },
    },
  };
}

function h264(rendition: Rendition, interlaced: boolean): VideoDescription {
  return {
    Width: rendition.width,
    Height: rendition.height,
    ScalingBehavior: 'DEFAULT',
    RespondToAfd: 'NONE',
    AntiAlias: 'ENABLED',
    CodecSettings: {
      Codec: 'H_264',
      H264Settings: {
        RateControlMode: 'QVBR',
        QvbrSettings: { QvbrQualityLevel: 7 },
        MaxBitrate: rendition.maxBitrate,
        CodecProfile: 'HIGH',
        CodecLevel: 'AUTO',
        GopSize: 2,
        GopSizeUnits: 'SECONDS',
        SceneChangeDetect: 'TRANSITION_DETECTION',
        FramerateControl: 'INITIALIZE_FROM_SOURCE',
        InterlaceMode: 'PROGRESSIVE',
        QualityTuningLevel: 'SINGLE_PASS_HQ',
      },
    },
    ...(interlaced
      ? {
          VideoPreprocessors: {
            Deinterlacer: { Algorithm: 'INTERPOLATE', Mode: 'ADAPTIVE', Control: 'NORMAL' },
          },
        }
      : {}),
  };
}

const M3U8 = { Container: 'M3U8', M3u8Settings: {} } as const;

/** The job's `Settings` for a master with `facts`. */
export function jobSettings(facts: MediaFacts, to: JobDestinations): JobSettings {
  const audio = facts.audio;
  const outputs: Output[] = [];
  if (facts.video !== null) {
    const { displayWidth, displayHeight, interlaced } = facts.video;
    for (const rendition of videoLadder(displayWidth, displayHeight)) {
      outputs.push({
        NameModifier: rendition.name,
        ContainerSettings: M3U8,
        VideoDescription: h264(rendition, interlaced),
        ...(audio !== null ? { AudioDescriptions: [aac(128_000, audio.channels)] } : {}),
      });
    }
  } else if (audio !== null) {
    for (const bitrate of audioBitrates(audio.channels)) {
      outputs.push({
        NameModifier: `_${bitrate / 1000}k`,
        ContainerSettings: M3U8,
        AudioDescriptions: [aac(bitrate, audio.channels)],
      });
    }
  }

  const groups: NonNullable<JobSettings['OutputGroups']> = [
    {
      Name: 'HLS',
      OutputGroupSettings: {
        Type: 'HLS_GROUP_SETTINGS',
        HlsGroupSettings: {
          Destination: `${to.hls}${HLS_BASE_NAME}`,
          SegmentLength: SEGMENT_SECONDS,
          MinSegmentLength: 0,
          SegmentControl: 'SEGMENTED_FILES',
          SegmentLengthControl: 'GOP_MULTIPLE',
          DirectoryStructure: 'SINGLE_DIRECTORY',
          OutputSelection: 'MANIFESTS_AND_SEGMENTS',
          ManifestDurationFormat: 'FLOATING_POINT',
          CodecSpecification: 'RFC_4281',
          StreamInfResolution: 'INCLUDE',
          ProgramDateTime: 'EXCLUDE',
          ClientCache: 'ENABLED',
          ManifestCompression: 'NONE',
        },
      },
      Outputs: outputs,
    },
  ];
  const top =
    facts.video !== null
      ? videoLadder(facts.video.displayWidth, facts.video.displayHeight)[0]
      : undefined;
  if (top !== undefined) {
    groups.push({
      Name: 'Frames',
      OutputGroupSettings: {
        Type: 'FILE_GROUP_SETTINGS',
        FileGroupSettings: { Destination: `${to.frames}${FRAME_BASE_NAME}` },
      },
      Outputs: [
        {
          ContainerSettings: { Container: 'RAW' },
          VideoDescription: {
            Width: top.width,
            Height: top.height,
            ScalingBehavior: 'DEFAULT',
            CodecSettings: {
              Codec: 'FRAME_CAPTURE',
              FrameCaptureSettings: {
                FramerateNumerator: 1,
                FramerateDenominator: frameInterval(facts.durationMs),
                MaxCaptures: MAX_FRAMES,
                Quality: 90,
              },
            },
          },
        },
      ],
    });
  }

  return {
    TimecodeConfig: { Source: 'ZEROBASED' },
    Inputs: [
      {
        FileInput: to.input,
        TimecodeSource: 'ZEROBASED',
        ...(facts.video !== null ? { VideoSelector: { Rotate: 'AUTO' } } : {}),
        ...(audio !== null
          ? { AudioSelectors: { 'Audio Selector 1': { DefaultSelection: 'DEFAULT' } } }
          : {}),
      },
    ],
    OutputGroups: groups,
  };
}
