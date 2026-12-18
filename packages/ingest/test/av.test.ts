import type { JobSettings } from '@aws-sdk/client-mediaconvert';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { isWebVtt } from '../src/captions.js';
import {
  audioBitrates,
  frameInterval,
  jobSettings,
  videoLadder,
} from '../src/process/av/job-settings.js';
import { choosePoster, posterCandidates } from '../src/process/av/poster.js';
import {
  checkMediaLimits,
  formatDuration,
  mediaFacts,
  type MediaFacts,
} from '../src/process/av/probe.js';
import { issueFromCaught } from '../src/process/errors.js';
import { memoryObjectStore, type MemoryObject } from '../src/process/objects.js';
import { recordedProbe as probeOf } from './process-support.js';
import { fixture } from './support.js';

const TO = {
  input: 's3://masters/masters/6b/dd/9d/3a/6bdd9d3a-0000-7000-8000-000000000000.mov',
  hls: 's3://media/media/6b/dd/9d/3a/6bdd9d3a-0000-7000-8000-000000000000/hls/',
  frames: 's3://derivatives/work/6b/dd/9d/3a/6bdd9d3a-0000-7000-8000-000000000000/frames/',
};

/** A video's facts as Probe would report them, for the profiles of the plan. */
function videoFacts(
  width: number,
  height: number,
  extra: Partial<MediaFacts['video'] & object> = {},
  durationMs = 600_000,
): MediaFacts {
  return {
    container: 'quicktime',
    durationMs,
    bitRate: null,
    video: {
      codec: 'PRORES',
      width,
      height,
      displayWidth: width,
      displayHeight: height,
      fps: 25,
      interlaced: false,
      rotation: 0,
      bitDepth: 10,
      ...extra,
    },
    audio: { codec: 'PCM', channels: 2, sampleRate: 48_000 },
    audioTracks: 1,
    embeddedCaptions: false,
  };
}

/** The renditions of a job as `name width x height max`. */
function ladderOf(settings: JobSettings): string[] {
  return (settings.OutputGroups?.[0]?.Outputs ?? []).map((output) => {
    const video = output.VideoDescription;
    const h264 = video?.CodecSettings?.H264Settings;
    const aac = output.AudioDescriptions?.[0]?.CodecSettings?.AacSettings;
    return video !== undefined
      ? `${output.NameModifier} ${video.Width}x${video.Height} ${h264?.MaxBitrate} ${aac?.CodingMode}`
      : `${output.NameModifier} audio ${aac?.Bitrate} ${aac?.CodingMode}`;
  });
}

describe('mediaFacts (recorded Probe responses of the demo account)', () => {
  it('summarises the MP4 fixture', () => {
    expect(mediaFacts(probeOf('probe-tiny-mp4.json'))).toEqual({
      container: 'mp4',
      durationMs: 5000,
      bitRate: 212350,
      video: {
        codec: 'AVC',
        width: 640,
        height: 360,
        displayWidth: 640,
        displayHeight: 360,
        fps: 25,
        interlaced: false,
        rotation: 0,
        bitDepth: 8,
      },
      audio: { codec: 'AAC', channels: 1, sampleRate: 44100 },
      audioTracks: 1,
      embeddedCaptions: false,
    });
  });

  it('summarises the WAV fixture', () => {
    expect(mediaFacts(probeOf('probe-tiny-wav.json'))).toMatchObject({
      container: 'wave',
      durationMs: 3000,
      video: null,
      audio: { codec: 'PCM', channels: 1, sampleRate: 8000 },
    });
  });

  it('rotates portrait video, squares anamorphic pixels and notices interlacing and captions', () => {
    const phone = mediaFacts({
      Container: {
        Duration: 12.5,
        Tracks: [
          {
            TrackType: 'video',
            Codec: 'HEVC',
            VideoProperties: { Width: 1920, Height: 1080, Rotation: 90 },
          },
        ],
      },
    });
    expect(phone.video).toMatchObject({ displayWidth: 1080, displayHeight: 1920, rotation: 90 });
    expect(phone.audio).toBeNull();

    const dv = mediaFacts({
      Container: {
        Duration: 60,
        Tracks: [
          {
            TrackType: 'video',
            Codec: 'DV',
            VideoProperties: {
              Width: 720,
              Height: 480,
              DisplayAspectRatio: { Numerator: 4, Denominator: 3 },
              CodecMetadata: { ScanType: 'Interlaced' },
            },
          },
          { TrackType: 'audio', Codec: 'PCM', AudioProperties: { Channels: 2 } },
          { TrackType: 'data', Codec: 'C608' },
        ],
      },
    });
    expect(dv.video).toMatchObject({ displayWidth: 640, displayHeight: 480, interlaced: true });
    expect(dv.embeddedCaptions).toBe(true);
  });

  it('refuses a file without a duration as unreadable', () => {
    expect(() => mediaFacts({ Container: { Tracks: [] } })).toThrow(/^media-unreadable: /);
  });
});

describe('checkMediaLimits', () => {
  it('refuses files over 6 hours, video works without video and audio works without audio', () => {
    expect(() => {
      checkMediaLimits(videoFacts(1920, 1080, {}, 7 * 3600_000), 'video');
    }).toThrow('media-too-long: the file runs 7:00:00; the limit is 6:00:00');
    const audioOnly = mediaFacts(probeOf('probe-tiny-wav.json'));
    expect(() => {
      checkMediaLimits(audioOnly, 'video');
    }).toThrow(/^media-no-video: /);
    expect(() => {
      checkMediaLimits(audioOnly, 'audio');
    }).not.toThrow();
    expect(() => {
      checkMediaLimits({ ...videoFacts(640, 360), audio: null, audioTracks: 0 }, 'audio');
    }).toThrow(/^media-no-audio: /);
    expect(formatDuration(125_000)).toBe('2:05');
  });
});

describe('the job settings', () => {
  it('never upscales: 4K and 1080p get three rungs, 720p two, smaller sources one', () => {
    expect(videoLadder(3840, 2160).map((r) => `${r.width}x${r.height}`)).toEqual([
      '1920x1080',
      '1280x720',
      '854x480',
    ]);
    expect(videoLadder(1280, 720).map((r) => r.name)).toEqual(['_720p', '_480p']);
    expect(videoLadder(640, 360)).toEqual([
      { width: 640, height: 360, maxBitrate: 1_500_000, name: '_360p' },
    ]);
    // Portrait video ladders on its short edge.
    expect(videoLadder(1080, 1920).map((r) => `${r.width}x${r.height}`)).toEqual([
      '1080x1920',
      '720x1280',
      '480x854',
    ]);
  });

  it('builds the ladder per input profile', () => {
    expect(ladderOf(jobSettings(videoFacts(1920, 1080), TO))).toEqual([
      '_1080p 1920x1080 6000000 CODING_MODE_2_0',
      '_720p 1280x720 3500000 CODING_MODE_2_0',
      '_480p 854x480 1500000 CODING_MODE_2_0',
    ]);
    const sd = jobSettings(videoFacts(640, 480, { width: 720, interlaced: true }), TO);
    expect(ladderOf(sd)).toEqual(['_480p 640x480 1500000 CODING_MODE_2_0']);
    expect(sd.OutputGroups?.[0]?.Outputs?.[0]?.VideoDescription?.VideoPreprocessors).toEqual({
      Deinterlacer: { Algorithm: 'INTERPOLATE', Mode: 'ADAPTIVE', Control: 'NORMAL' },
    });
    const stereo = { codec: 'PCM', channels: 2, sampleRate: 48_000 };
    const audio: MediaFacts = { ...videoFacts(1, 1), video: null, audio: stereo };
    expect(ladderOf(jobSettings(audio, TO))).toEqual([
      '_128k audio 128000 CODING_MODE_2_0',
      '_64k audio 64000 CODING_MODE_2_0',
    ]);
    expect(audioBitrates(1)).toEqual([64_000]);
  });

  it('matches the job that ran on the demo account for the MP4 fixture', () => {
    const settings = jobSettings(mediaFacts(probeOf('probe-tiny-mp4.json')), TO);
    expect(settings).toMatchSnapshot();
    const frames = settings.OutputGroups?.[1];
    expect(frames?.OutputGroupSettings?.FileGroupSettings?.Destination).toBe(`${TO.frames}frame`);
    expect(
      frames?.Outputs?.[0]?.VideoDescription?.CodecSettings?.FrameCaptureSettings,
    ).toMatchObject({ FramerateNumerator: 1, FramerateDenominator: 1, MaxCaptures: 10 });
  });

  it('captures at most ten frames, at least a second apart', () => {
    expect(frameInterval(5_000)).toBe(1);
    expect(frameInterval(600_000)).toBe(60);
    expect(frameInterval(61_000)).toBe(7);
  });

  it('leaves out audio when a video has none', () => {
    const silent = jobSettings({ ...videoFacts(1280, 720), audio: null, audioTracks: 0 }, TO);
    expect(silent.Inputs?.[0]?.AudioSelectors).toBeUndefined();
    expect(silent.OutputGroups?.[0]?.Outputs?.[0]?.AudioDescriptions).toBeUndefined();
  });
});

describe('the poster', () => {
  const frames = [0, 1000, 2000, 3000, 4000].map((atMs, i) => ({ key: `f.${i}.jpg`, atMs }));

  it('tries the frames nearest a tenth of the running time first', () => {
    expect(posterCandidates(frames, 30_000).map((f) => f.atMs)).toEqual([
      3000, 2000, 4000, 1000, 0,
    ]);
  });

  it('passes over black frames', async () => {
    const objects = new Map<string, MemoryObject>();
    const store = memoryObjectStore(objects);
    for (const [i, level] of [0, 8, 140, 30, 60].entries()) {
      const jpeg = await sharp({
        create: { width: 8, height: 8, channels: 3, background: { r: level, g: level, b: 0 } },
      })
        .jpeg()
        .toBuffer();
      store.put('d', `f.${i}.jpg`, new Uint8Array(jpeg));
    }
    expect(await choosePoster(store, 'd', frames, 5000)).toBe('f.2.jpg');
    await expect(choosePoster(store, 'd', [], 5000)).rejects.toThrow(/no frame captures/);
  });
});

describe('issueFromCaught for MediaConvert jobs', () => {
  it('reports the job error code and message, as the job or wrapped in Job', () => {
    for (const cause of [
      { ErrorCode: 1010, ErrorMessage: 'Unsupported codec' },
      { Job: { ErrorCode: 1010, ErrorMessage: 'Unsupported codec' } },
    ]) {
      expect(
        issueFromCaught({ Error: 'MediaConvert.JobFailed', Cause: JSON.stringify(cause) }),
      ).toEqual({
        code: 'transcode-failed',
        message: 'MediaConvert error 1010: Unsupported codec',
      });
    }
    expect(issueFromCaught({ Error: 'States.Timeout', Cause: 'timed out' }, 'transcode')).toEqual({
      code: 'step-failed',
      message: 'The transcode step failed: States.Timeout: timed out',
    });
  });
});

describe('isWebVtt', () => {
  it('recognises the WebVTT signature, with or without a byte order mark', () => {
    expect(isWebVtt(fixture('tiny.vtt'))).toBe(true);
    expect(isWebVtt(new TextEncoder().encode('﻿WEBVTT - captions\n'))).toBe(true);
    expect(isWebVtt(new TextEncoder().encode('WEBVTT'))).toBe(true);
    expect(isWebVtt(new TextEncoder().encode('WEBVTTX\n'))).toBe(false);
    expect(isWebVtt(new TextEncoder().encode('1\n00:00:01,000 --> 00:00:02,000\n'))).toBe(false);
  });
});
