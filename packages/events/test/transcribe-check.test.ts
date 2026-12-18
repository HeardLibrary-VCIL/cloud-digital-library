import type { TranscriptionSource } from '@cdl/db';
import { describe, expect, it } from 'vitest';
import { decideTranscription, transcriptionJobName, type Decision } from '../src/index.js';

/** TranscribeFileSet's Check policy (S2, design report §3.5), as a decision table. */

const SHA = 'ab12cd34'.padEnd(64, '0');
const OTHER_SHA = 'ff'.padEnd(64, '1');

const batch = {
  id: '0190a000-0000-7000-8000-0000000000b1',
  processing: { transcribe: true },
  approvedBy: 'approver',
};

const video: TranscriptionSource = {
  fileSetId: '0190a000-0000-7000-8000-000000000010',
  workId: '0190a000-0000-7000-8000-000000000001',
  role: 'A',
  mediaKind: 'video',
  status: 'complete',
  sha256: SHA,
  mime: 'video/mp4',
  size: 120_000_000,
  masterKey: 'masters/01/90/a0/00/0190a000-0000-7000-8000-000000000010.mp4',
  durationMs: 480_000,
  audioTracks: 1,
  batch,
  transcripts: [],
};

const transcript = (
  status: 'pending' | 'complete' | 'no-speech' | 'failed',
  over: Partial<TranscriptionSource['transcripts'][number]> = {},
) => ({
  id: '0190a000-0000-7000-8000-0000000000c1',
  language: 'en-US',
  source: 'transcribe',
  status,
  mediaSha256: SHA,
  recipe: 'transcribe-v1',
  version: 2,
  jobName: 'job',
  ...over,
});

const request = { by: 'editor', reason: 'backfill' };
const transcribe = (over: Partial<Extract<Decision, { decision: 'transcribe' }>> = {}) => ({
  decision: 'transcribe',
  mediaFormat: 'mp4',
  version: 1,
  requestedBy: 'approver',
  ...over,
});
const skip = (reason: string) => ({ decision: 'skip', reason });

describe('decideTranscription', () => {
  const cases: [
    string,
    TranscriptionSource | undefined,
    { request?: typeof request; retryFailed?: boolean },
    object,
  ][] = [
    ['a file set that is gone', undefined, {}, skip('gone')],
    ['a preservation file', { ...video, role: 'P' }, {}, skip('not-av')],
    ['an image', { ...video, mediaKind: 'image' }, {}, skip('not-av')],
    ['a PDF', { ...video, mediaKind: 'pdf' }, {}, skip('not-av')],
    ['a file set still processing', { ...video, status: 'pending' }, {}, skip('not-av')],
    ['no digest', { ...video, sha256: null }, {}, skip('not-av')],
    [
      'no audio track (free regardless)',
      { ...video, audioTracks: 0 },
      { request },
      skip('no-audio'),
    ],
    [
      'a current transcript of this master',
      { ...video, transcripts: [transcript('complete')] },
      { request },
      skip('current'),
    ],
    [
      'no speech in this master',
      { ...video, transcripts: [transcript('no-speech')] },
      {},
      skip('current'),
    ],
    [
      'a failure on this master',
      { ...video, transcripts: [transcript('failed')] },
      { request },
      skip('failed-before'),
    ],
    [
      'a failure on this master, retried',
      { ...video, transcripts: [transcript('failed')] },
      { retryFailed: true },
      transcribe({ version: 3 }),
    ],
    [
      'the batch did not ask',
      { ...video, batch: { ...batch, processing: { transcribe: false } } },
      {},
      skip('batch-off'),
    ],
    ['no batch: the stage default is off', { ...video, batch: null }, {}, skip('batch-off')],
    [
      'an explicit request on a batch that did not ask',
      { ...video, batch: null },
      { request },
      transcribe({ requestedBy: 'editor' }),
    ],
    ['a QuickTime master', { ...video, mime: 'video/quicktime' }, {}, skip('needs-extract')],
    [
      'an AIFF master',
      { ...video, mediaKind: 'audio', mime: 'audio/aiff' },
      {},
      skip('needs-extract'),
    ],
    ['a master over 2 GB', { ...video, size: 2_180_000_000 }, { request }, skip('needs-extract')],
    ['an MP4 the batch asked for', video, {}, transcribe()],
    [
      'an MP3',
      { ...video, mediaKind: 'audio', mime: 'audio/mpeg', audioTracks: null },
      {},
      transcribe({ mediaFormat: 'mp3' }),
    ],
    [
      'a job of this master running: same version',
      { ...video, transcripts: [transcript('pending')] },
      {},
      transcribe({ version: 2 }),
    ],
    [
      'a transcript of an earlier master',
      { ...video, transcripts: [transcript('complete', { mediaSha256: OTHER_SHA })] },
      {},
      transcribe({ version: 3 }),
    ],
    [
      'a transcript by an older recipe',
      { ...video, transcripts: [transcript('complete', { recipe: 'transcribe-v0' })] },
      {},
      transcribe({ version: 3 }),
    ],
  ];

  it.each(cases)('%s', (_, source, options, expected) => {
    expect(decideTranscription(source, { language: 'en-US', ...options })).toEqual(expected);
  });
});

describe('transcriptionJobName', () => {
  it('names the stage, file set, master and attempt, and nothing a title could leak into', () => {
    const name = transcriptionJobName('cdl-share', video.fileSetId, SHA, 2);
    expect(name).toBe('cdl-share-0190a000-0000-7000-8000-000000000010-ab12cd34-tv1-2');
    // Transcribe's job-name pattern and length limit.
    expect(name).toMatch(/^[0-9a-zA-Z._-]{1,200}$/);
  });
});
