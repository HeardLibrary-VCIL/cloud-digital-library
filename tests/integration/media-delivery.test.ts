import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mediaPrefix } from '../../packages/iiif-image/src/pairtree.js';
import {
  openAdminApiSession,
  required,
  usesExistingStaff,
  type AdminApiSession,
} from './support/admin-api.js';
import { awsClientConfig, fetchWithRetry, stackOutputs, stageUnderTest } from './support/stage.js';

/**
 * Slice S16a done-when (ADR 0032) against a deployed stage: a probe object in the media bucket
 * is served at `/media/...` through the stage's distribution with open CORS for the public
 * site's origin (a simple GET, a preflight and a byte range), keys nothing put there answer 403,
 * and an Admin API session signs in (on demo and share as the existing staff). The probe is a run-scoped
 * text file under a fresh UUID's pairtree, deleted afterwards.
 */

const stage = stageUnderTest();
const s3 = new S3Client(awsClientConfig);
const RUN_ID = randomUUID();
const KEY = `${mediaPrefix(RUN_ID)}s16a-probe.txt`;
const BODY = `S16a media probe ${RUN_ID}\n`;

let bucket: string;
let mediaBase: string;
/** The public site's origin where the stage has one (demo, share), else any other origin. */
let siteOrigin: string;
let put = false;

beforeAll(async () => {
  const [data, edge] = await Promise.all([
    stackOutputs(stage, 'Data'),
    stackOutputs(stage, 'Edge'),
  ]);
  bucket = required(data, 'MediaBucketName');
  mediaBase = required(edge, 'MediaBaseUrl');
  const site = await stackOutputs(stage, 'PublicSite').catch(() => undefined);
  siteOrigin = new URL(site?.['PublicSiteUrl'] ?? 'https://example.org/').origin;
  await s3.send(
    new PutObjectCommand({ Bucket: bucket, Key: KEY, Body: BODY, ContentType: 'text/plain' }),
  );
  put = true;
});

afterAll(async () => {
  if (put) await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: KEY }));
});

/** `https://<distribution>/media/<pairtree>/s16a-probe.txt`: the S3 key at the same path. */
const url = (key = KEY) => `${mediaBase}/${key.slice('media/'.length)}`;

describe('/media/* through CloudFront', () => {
  it('serves the object to the public site, with CORS', async () => {
    const response = await fetchWithRetry(url(), { headers: { origin: siteOrigin } });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(BODY);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-expose-headers')).toContain('Content-Range');
    expect(response.headers.get('strict-transport-security')).toContain('max-age=63072000');
  });

  it('answers the CORS preflight of a ranged GET', async () => {
    const response = await fetchWithRetry(url(), {
      method: 'OPTIONS',
      headers: {
        origin: siteOrigin,
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'range',
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-allow-methods')).toContain('GET');
  });

  it('serves byte ranges', async () => {
    const response = await fetchWithRetry(url(), {
      headers: { origin: siteOrigin, range: 'bytes=0-4' },
    });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(`bytes 0-4/${BODY.length}`);
    expect(await response.text()).toBe(BODY.slice(0, 5));
  });

  it('answers 403 for a key that is not there (no listing)', async () => {
    const response = await fetchWithRetry(url(`${mediaPrefix(randomUUID())}missing.txt`));
    expect(response.status).toBe(403);
  });
});

describe('Admin API session', () => {
  let session: AdminApiSession | undefined;
  afterAll(async () => {
    await session?.close();
  });

  const existing = usesExistingStaff(stage);
  it(`signs in ${existing ? "the stage's existing staff" : 'throwaway users'}`, async () => {
    session = await openAdminApiSession(stage, `s16a${RUN_ID.slice(0, 8)}`);
    expect(session.existingStaff).toBe(existing);
    for (const who of ['viewer', 'editor', 'admin'] as const) {
      expect((await session.call(who, 'GET', '/works?limit=1')).status, who).toBe(200);
    }
    expect(session.hasRole('none')).toBe(!existing);
  });
});
