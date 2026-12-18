import { fileSets, listBatchRows, listDerivatives, listFileSetSteps } from '@cdl/db';
import { createTestDatabase, type TestDatabase } from '@cdl/db/pglite';
import { captionsKey, hlsPrefix, pyramidKey } from '@cdl/iiif-image/pairtree';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { approvedBatch, BUCKETS, harness, processBatch, type Harness } from './process-support.js';
import { csv, fileRow, fixture } from './support.js';

let t: TestDatabase;
let h: Harness;
beforeAll(async () => {
  t = await createTestDatabase();
  h = harness(t.db);
  h.ingestibleWorkTypes = ['image', 'video', 'audio'];
});
afterAll(async () => {
  await t.close();
});

let unique = 0;
const next = () => `${(unique += 1)}`;

/** A video with captions, an audio file and a corrupt MP4: the S16b fixture batch. */
function avBatch(s: string) {
  return {
    sheet: csv([
      fileRow(`V-${s}`, `V1-${s}`, {
        work_type: 'video',
        filename: 'film.mp4',
        captions: 'film.vtt',
        label: 'Reel 1',
      }),
      fileRow(`A-${s}`, `A1-${s}`, { work_type: 'audio', filename: 'tone.wav' }),
      fileRow(`C-${s}`, `C1-${s}`, { work_type: 'video', filename: 'corrupt.mp4' }),
    ]),
    files: {
      'film.mp4': fixture('tiny.mp4'),
      'film.vtt': fixture('tiny.vtt'),
      'tone.wav': fixture('tiny.wav'),
      'corrupt.mp4': fixture('corrupt.mp4'),
    },
  };
}

describe('video and audio file sets (S16b)', () => {
  it('streams a video and an audio file, makes a poster, and fails a corrupt MP4', async () => {
    const s = next();
    const { sheet, files } = avBatch(s);
    const batch = await approvedBatch(h, sheet, files);
    const { outcomes, status } = await processBatch(h, batch.id);

    expect(outcomes.map((o) => [o.state.row, o.failed, o.ran.join(' ')])).toEqual([
      [2, false, 'mime digest exif master probe transcode collect pyramid finalize'],
      [3, false, 'mime digest exif master probe transcode collect finalize'],
      [4, true, 'mime digest exif master probe'],
    ]);
    expect(status).toBe('completed_with_errors');
    const rows = (await listBatchRows(t.db, batch.id, { limit: 10 })).items;
    expect(rows.map((r) => r.status)).toEqual(['completed', 'completed', 'failed']);
    expect(rows[2]?.errors).toEqual([
      {
        code: 'media-unreadable',
        message: 'The input file was recognized but appears to be malformed or corrupt.',
      },
    ]);

    // The video: its facts, its poster as its own image, its stream and caption track.
    const videoId = rows[0]?.fileSetId ?? '';
    const [video] = await t.db.select().from(fileSets).where(eq(fileSets.id, videoId));
    expect(video).toMatchObject({
      status: 'complete',
      mime: 'video/mp4',
      mediaKind: 'video',
      durationMs: 5000,
      pyramidKey: pyramidKey(videoId),
      // The poster: a 64 x 36 frame capture of the simulated job.
      width: 64,
      height: 36,
      media: {
        container: 'mp4',
        durationMs: 5000,
        video: expect.objectContaining({
          codec: 'AVC',
          displayWidth: 640,
          displayHeight: 360,
        }) as object,
        audio: { codec: 'AAC', channels: 1, sampleRate: 44100 },
      },
    });
    expect(
      (await listDerivatives(t.db, videoId)).map((d) => [d.kind, d.language, d.key, d.status]),
    ).toEqual([
      ['captions', 'en', captionsKey(videoId, 'en'), 'complete'],
      ['hls', null, `${hlsPrefix(videoId)}index.m3u8`, 'complete'],
    ]);
    const [hls] = await listDerivatives(t.db, videoId, 'hls');
    expect(hls).toMatchObject({
      mime: 'application/vnd.apple.mpegurl',
      width: 640,
      height: 360,
      durationMs: 5000,
      attributes: {
        jobId: '1791745340580-vvcrj6',
        renditions: [{ width: 640, height: 360, maxBitrate: 1_500_000, name: '_360p' }],
      },
    });
    const captions = h.objects.get(`${BUCKETS.media}/${captionsKey(videoId, 'en')}`);
    expect(new TextDecoder().decode(captions?.body)).toMatch(/^WEBVTT\n/);
    expect(captions?.contentType).toBe('text/vtt; charset=utf-8');
    // The black and near-black frames are passed over for the first one with a picture.
    expect(
      (await listFileSetSteps(t.db, videoId)).find((step) => step.step === 'poster')?.output,
    ).toMatchObject({ key: pyramidKey(videoId), width: 64, height: 36 });

    // The audio file: a stream, no poster, no image.
    const audioId = rows[1]?.fileSetId ?? '';
    const [audio] = await t.db.select().from(fileSets).where(eq(fileSets.id, audioId));
    expect(audio).toMatchObject({
      status: 'complete',
      mediaKind: 'audio',
      durationMs: 3033,
      pyramidKey: null,
      width: null,
    });
    const [audioHls] = await listDerivatives(t.db, audioId, 'hls');
    expect(audioHls).toMatchObject({
      width: null,
      durationMs: 3033,
      attributes: { renditions: [{ bitrate: 64_000 }] },
    });

    // The corrupt MP4 failed at the probe; nothing was transcoded.
    const corruptId = rows[2]?.fileSetId ?? '';
    expect(
      Object.fromEntries(
        (await listFileSetSteps(t.db, corruptId)).map((step) => [step.step, step.status]),
      ),
    ).toEqual({
      mime: 'succeeded',
      digest: 'succeeded',
      exif: 'skipped',
      master: 'succeeded',
      probe: 'failed',
    });
    expect(await listDerivatives(t.db, corruptId)).toEqual([]);

    // Approving again changes nothing: the finished batch is left alone.
    const again = await processBatch(h, batch.id, 'run-2');
    expect(again.start.process).toBe(false);
    expect(again.outcomes).toEqual([]);
  });

  it('fails the row with the job error when the MediaConvert job fails', async () => {
    const s = next();
    const batch = await approvedBatch(
      h,
      csv([fileRow(`F-${s}`, `F1-${s}`, { work_type: 'video', filename: 'film.mp4' })]),
      { 'film.mp4': fixture('tiny.mp4') },
    );
    h.failJob = {
      Error: 'States.TaskFailed',
      Cause: JSON.stringify({ ErrorCode: 1010, ErrorMessage: 'Unsupported codec', Id: 'j-1' }),
    };
    try {
      const { outcomes, status } = await processBatch(h, batch.id);
      expect(outcomes.map((o) => o.ran.at(-1))).toEqual(['transcode']);
      expect(status).toBe('completed_with_errors');
    } finally {
      delete h.failJob;
    }
    const [row] = (await listBatchRows(t.db, batch.id, { limit: 10 })).items;
    expect(row?.errors).toEqual([
      { code: 'transcode-failed', message: 'MediaConvert error 1010: Unsupported codec' },
    ]);
  });
});
