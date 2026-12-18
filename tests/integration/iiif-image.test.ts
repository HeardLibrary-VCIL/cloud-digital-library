import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pyramidKey } from '../../packages/iiif-image/src/pairtree.js';
import {
  VALIDATOR_IMAGE_ID,
  buildPyramid,
  validatorImage,
} from '../../packages/iiif-image/test/fixtures.js';
import {
  awsClientConfig,
  deploymentTarget,
  fetchWithRetry,
  stackOutputs,
  stageUnderTest,
} from './support/stage.js';

/**
 * Slice S3 done-when (build plan §6.13): info.json 200, tile 200 and the direct Function URL
 * 403 against a deployed stage, plus the official IIIF Image API validator. Fixtures are
 * uploaded to the stage's derivatives bucket and deleted afterwards.
 */

const stage = stageUnderTest();
const s3 = new S3Client(awsClientConfig);

/** A fresh file-set id per run, so concurrent runs and CloudFront's cache never interfere. */
const RUN_ID = randomUUID();
const uploaded: string[] = [];

let bucket: string;
let domain: string;
let functionUrl: string;

async function uploadPyramid(id: string, quality?: number): Promise<{ width: number }> {
  const pyramid = await buildPyramid(validatorImage(), quality);
  const key = pyramidKey(id);
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: pyramid.body,
      ContentType: 'image/tiff',
      Metadata: pyramid.metadata,
      ChecksumAlgorithm: 'CRC64NVME',
    }),
  );
  uploaded.push(key);
  return { width: pyramid.width };
}

const iiif = (path: string, init?: RequestInit) =>
  fetchWithRetry(`https://${domain}/iiif/${path}`, init);

beforeAll(async () => {
  const [data, edge] = await Promise.all([
    stackOutputs(stage, 'Data'),
    stackOutputs(stage, 'Edge'),
  ]);
  bucket = data['DerivativesBucketName'] ?? '';
  domain = edge['DistributionDomainName'] ?? '';
  functionUrl = edge['IiifImageFunctionUrl'] ?? '';
  expect(bucket).toMatch(new RegExp(`^cdl-${stage}-derivatives-`));
  expect(domain).toMatch(/\.cloudfront\.net$/);
  // The region is validated as [a-z0-9-], so it needs no escaping.
  const host = `[a-z0-9]+\\.lambda-url\\.${deploymentTarget.region}\\.on\\.aws`;
  expect(functionUrl).toMatch(new RegExp(`^https://${host}/$`));

  // The validator image keeps its own id (the validator asks for it by name); our own checks
  // use a run-scoped id. Lossless-quality JPEG keeps the validator's colour checks exact.
  await Promise.all([uploadPyramid(RUN_ID), uploadPyramid(VALIDATOR_IMAGE_ID, 100)]);
});

afterAll(async () => {
  await Promise.all(
    uploaded.map((Key) => s3.send(new DeleteObjectCommand({ Bucket: bucket, Key }))),
  );
});

describe(`IIIF Image API on ${stage}`, () => {
  it('serves info.json (3.0) through CloudFront with ids on the CloudFront host', async () => {
    const response = await iiif(`3/${RUN_ID}/info.json`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^application\/(ld\+)?json/);
    const info = (await response.json()) as Record<string, unknown>;
    expect(info).toMatchObject({
      id: `https://${domain}/iiif/3/${RUN_ID}`,
      type: 'ImageService3',
      profile: 'level2',
      width: 1000,
      height: 1000,
    });
  });

  it('serves a 256 px tile as JPEG', async () => {
    const response = await iiif(`3/${RUN_ID}/0,0,256,256/256,/0/default.jpg`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/jpeg');
    const tile = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
    expect(tile).toMatchObject({ format: 'jpeg', width: 256, height: 256 });
  });

  it('serves Image API 2.1 too', async () => {
    const response = await iiif(`2/${RUN_ID}/info.json`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ '@id': `https://${domain}/iiif/2/${RUN_ID}` });
  });

  it('answers 404 for an unknown file set and for a non-UUID identifier', async () => {
    expect((await iiif(`3/${randomUUID()}/info.json`)).status).toBe(404);
    expect((await iiif('3/not-a-file-set/info.json')).status).toBe(404);
  });

  it('caches tiles at the edge', async () => {
    const path = `3/${RUN_ID}/256,256,256,256/256,/0/default.jpg`;
    const statuses: (string | null)[] = [];
    for (let i = 0; i < 4; i += 1) {
      statuses.push((await iiif(path)).headers.get('x-cache'));
    }
    expect(statuses[0]).toMatch(/Miss from cloudfront/i);
    expect(statuses.slice(1)).toContainEqual(expect.stringMatching(/Hit from cloudfront/i));
  });

  it('adds the security headers and CORS', async () => {
    const response = await iiif(`3/${RUN_ID}/info.json`);
    expect(response.headers.get('strict-transport-security')).toBe(
      'max-age=63072000; includeSubDomains',
    );
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('redirects plain HTTP to HTTPS', async () => {
    const response = await fetchWithRetry(`http://${domain}/iiif/3/${RUN_ID}/info.json`);
    expect(response.status).toBe(301);
    expect(response.headers.get('location')).toBe(`https://${domain}/iiif/3/${RUN_ID}/info.json`);
  });

  it('refuses unsigned requests to the Function URL (403): CloudFront is the only way in', async () => {
    const direct = await fetchWithRetry(`${functionUrl}iiif/3/${RUN_ID}/info.json`);
    expect(direct.status).toBe(403);
    const ping = await fetchWithRetry(`${functionUrl}iiif/3`);
    expect(ping.status).toBe(403);
  });

  it('passes the IIIF Image API 3.0 validator at level 2', () => {
    const validator = spawnSync(
      join(import.meta.dirname, '..', '..', 'scripts', 'iiif-validator.sh'),
      [
        '-s',
        domain,
        '-p',
        'iiif/3',
        '-i',
        VALIDATOR_IMAGE_ID,
        '--scheme',
        'https',
        '--version',
        '3.0',
        '--level',
        '2',
      ],
      { encoding: 'utf8', timeout: 600_000 },
    );
    const output = `${validator.stdout}\n${validator.stderr}`;
    // The validator prints one line per test and a final summary; keep it in the test log.
    console.log(output);
    expect(validator.status, output).toBe(0);
  });
});
