import {
  GetObjectCommand,
  HeadObjectCommand,
  NotFound,
  S3Client,
  S3ServiceException,
  type GetObjectCommandOutput,
} from '@aws-sdk/client-s3';
import type { Context } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import { Logger } from '@aws-lambda-powertools/logger';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pyramidKey } from '../src/pairtree.js';
import type { LambdaEvent, LambdaResponse } from '../src/serverless-iiif/contracts.js';
import { handleRequest, handler } from '../src/serverless-iiif/index.js';
import { resetS3Client } from '../src/serverless-iiif/resolvers.js';
import {
  VALIDATOR_IMAGE_ID,
  buildPyramid,
  validatorImage,
  type PyramidFixture,
} from './fixtures.js';

const BUCKET = 'cdl-dev-x-derivatives-123456789012';
const HOST = 'd111111abcdef8.cloudfront.net';
const ID = VALIDATOR_IMAGE_ID;

const s3 = mockClient(S3Client);
let pyramid: PyramidFixture;

function urlEvent(path: string, headers: Record<string, string> = {}): LambdaEvent {
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath: path,
    rawQueryString: '',
    headers: {
      host: 'abc123.lambda-url.us-east-1.on.aws',
      'x-forwarded-proto': 'https',
      'x-forwarded-port': '443',
      'x-forwarded-host': HOST,
      ...headers,
    },
    requestContext: {
      accountId: '123456789012',
      apiId: 'abc123',
      domainName: 'abc123.lambda-url.us-east-1.on.aws',
      domainPrefix: 'abc123',
      http: {
        method: 'GET',
        path,
        protocol: 'HTTP/1.1',
        sourceIp: '192.0.2.1',
        userAgent: 'vitest',
      },
      requestId: 'req-1',
      routeKey: '$default',
      stage: '$default',
      time: '08/Oct/2026:00:00:00 +0000',
      timeEpoch: 0,
    },
    isBase64Encoded: false,
  };
}

const context = { callbackWaitsForEmptyEventLoop: true } as Context;

const request = (path: string, headers?: Record<string, string>): Promise<LambdaResponse> =>
  handleRequest(urlEvent(path, headers), context);

function json(response: LambdaResponse): Record<string, unknown> {
  return JSON.parse(String(response.body)) as Record<string, unknown>;
}

function s3Error(name: string, httpStatusCode: number): S3ServiceException {
  return new S3ServiceException({ name, $fault: 'client', $metadata: { httpStatusCode } });
}

/** Serves a grey `width` × `height` pyramid under `id`. */
async function serveImage(id: string, width: number, height: number): Promise<void> {
  const image = await buildPyramid(
    await sharp({ create: { width, height, channels: 3, background: '#808080' } })
      .png()
      .toBuffer(),
  );
  s3.on(HeadObjectCommand, { Bucket: BUCKET, Key: pyramidKey(id) }).resolves({
    Metadata: image.metadata,
  });
  s3.on(GetObjectCommand, { Bucket: BUCKET, Key: pyramidKey(id) }).callsFake(() => ({
    Body: Readable.from([image.body]) as unknown as GetObjectCommandOutput['Body'],
  }));
}

/** The metadata of the image a request renders; fails unless it answers 200. */
async function rendered(path: string): ReturnType<ReturnType<typeof sharp>['metadata']> {
  const response = await request(path);
  expect(response.statusCode, String(response.body)).toBe(200);
  return sharp(Buffer.from(response.body as Uint8Array)).metadata();
}

beforeAll(async () => {
  process.env['sourceBucket'] = BUCKET;
  pyramid = await buildPyramid(validatorImage());
});

afterAll(() => {
  s3.restore();
  delete process.env['sourceBucket'];
});

beforeEach(() => {
  s3.reset();
  resetS3Client();
  s3.on(HeadObjectCommand, { Bucket: BUCKET, Key: pyramidKey(ID) }).resolves({
    Metadata: pyramid.metadata,
  });
  s3.on(GetObjectCommand, { Bucket: BUCKET, Key: pyramidKey(ID) }).callsFake(() => ({
    Body: Readable.from([pyramid.body]) as unknown as GetObjectCommandOutput['Body'],
  }));
});

describe('IIIF Image API 3.0', () => {
  it('answers info.json from S3 metadata alone, with ids on the forwarded CloudFront host', async () => {
    const response = await request(`/iiif/3/${ID}/info.json`);
    expect(response.statusCode).toBe(200);
    expect(response.headers?.['Content-Type']).toMatch(/^application\/(ld\+)?json/);
    const info = json(response);
    expect(info).toMatchObject({
      '@context': 'http://iiif.io/api/image/3/context.json',
      id: `https://${HOST}/iiif/3/${ID}`,
      type: 'ImageService3',
      protocol: 'http://iiif.io/api/image',
      profile: 'level2',
      width: 1000,
      height: 1000,
      tiles: [expect.objectContaining({ width: 256, height: 256 }) as unknown],
    });
    // Geometry comes from HeadObject metadata; the image itself is not read for info.json.
    expect(s3.commandCalls(HeadObjectCommand)).toHaveLength(1);
    expect(s3.commandCalls(HeadObjectCommand)[0]?.args[0].input).toEqual({
      Bucket: BUCKET,
      Key: `pyramids/67/35/2c/cc/${ID}.tif`,
    });
    expect(s3.commandCalls(GetObjectCommand)).toHaveLength(0);
  });

  it('renders a 256 px tile from the pyramid', async () => {
    const response = await request(`/iiif/3/${ID}/0,0,256,256/256,/0/default.jpg`);
    expect(response.statusCode).toBe(200);
    expect(response.headers?.['Content-Type']).toBe('image/jpeg');
    const tile = await sharp(Buffer.from(response.body as Uint8Array)).metadata();
    expect(tile).toMatchObject({ format: 'jpeg', width: 256, height: 256 });
    expect(s3.commandCalls(GetObjectCommand)).toHaveLength(1);
  });

  it('renders a scaled full image as PNG', async () => {
    const response = await request(`/iiif/3/${ID}/full/250,/0/default.png`);
    expect(response.statusCode).toBe(200);
    const image = await sharp(Buffer.from(response.body as Uint8Array)).metadata();
    expect(image).toMatchObject({ format: 'png', width: 250, height: 250 });
  });

  it("renders the content embedder's 1,024 px sizes (ADR 0040)", async () => {
    // @cdl/events' embeddingImagePath asks for `max`, `1024,` or `,1024` rather than
    // `!1024,1024`; both forms must render.
    const WIDE = '0190a000-0000-7000-8000-0000000000aa';
    await serveImage(WIDE, 3000, 750);

    expect(await rendered(`/iiif/3/${WIDE}/full/!1024,1024/0/default.jpg`)).toMatchObject({
      width: 1024,
      height: 256,
    });
    expect(await rendered(`/iiif/3/${WIDE}/full/1024,/0/default.jpg`)).toMatchObject({
      format: 'jpeg',
      width: 1024,
      height: 256,
    });
    expect(await rendered(`/iiif/3/${ID}/full/max/0/default.jpg`)).toMatchObject({
      width: 1000,
      height: 1000,
    });
  });

  describe('best-fit sizes larger than the image (iiif-processor 8 answered 400)', () => {
    // A MET access image on demo: 553 × 1467, so `!600,600` (search grid card) exceeds its
    // width while still being a downscale, and `!300,300` (list row) fits inside it.
    const TALL = '01a1a833-7289-7415-8f5c-72edb4be5d53';

    beforeEach(async () => {
      await serveImage(TALL, 553, 1467);
    });

    it('fits !600,600 into the image without upscaling: 226 × 600', async () => {
      const response = await request(`/iiif/3/${TALL}/full/!600,600/0/default.jpg`);
      expect(response.statusCode).toBe(200);
      expect(response.headers?.['Content-Type']).toBe('image/jpeg');
      expect(await sharp(Buffer.from(response.body as Uint8Array)).metadata()).toMatchObject({
        format: 'jpeg',
        width: 226,
        height: 600,
      });
    });

    it('still fits !300,300 into the image: 113 × 300', async () => {
      expect(await rendered(`/iiif/3/${TALL}/full/!300,300/0/default.jpg`)).toMatchObject({
        width: 113,
        height: 300,
      });
    });

    it('serves a box larger than the image on both sides at the image size', async () => {
      expect(await rendered(`/iiif/3/${TALL}/full/!1600,1600/0/default.jpg`)).toMatchObject({
        width: 553,
        height: 1467,
      });
      expect(await rendered(`/iiif/3/${ID}/full/!1024,1024/0/default.jpg`)).toMatchObject({
        width: 1000,
        height: 1000,
      });
    });

    it('fits a region, not the whole image', async () => {
      // The 553 × 400 top of the image into 600 × 600: the region at its own size.
      expect(await rendered(`/iiif/3/${TALL}/0,0,553,400/!600,600/0/default.jpg`)).toMatchObject({
        width: 553,
        height: 400,
      });
      // The 553 × 553 square into 600 × 300: limited by the height.
      expect(await rendered(`/iiif/3/${TALL}/square/!600,300/0/default.jpg`)).toMatchObject({
        width: 300,
        height: 300,
      });
    });

    it('upscales only when asked with ^', async () => {
      expect(await rendered(`/iiif/3/${TALL}/full/%5E!1600,1600/0/default.jpg`)).toMatchObject({
        width: 603,
        height: 1600,
      });
    });

    it('still refuses sizes that require upscaling without ^', async () => {
      for (const size of ['600,', ',1600', '600,1600']) {
        const response = await request(`/iiif/3/${TALL}/full/${size}/0/default.jpg`);
        expect(response).toMatchObject({
          statusCode: 400,
          body: 'Requested size requires upscaling',
        });
      }
    });
  });

  it('rejects an invalid region with 400', async () => {
    const response = await request(`/iiif/3/${ID}/nonsense/max/0/default.jpg`);
    expect(response.statusCode).toBe(400);
  });

  it("logs every 4xx answer, including the processor's error results", async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      await request(`/iiif/3/${ID}/full/1200,/0/default.jpg`);
      await request('/iiif/3/not-a-uuid/info.json');
      expect(warn.mock.calls).toEqual([
        [
          'IIIF request rejected',
          {
            statusCode: 400,
            path: `/iiif/3/${ID}/full/1200,/0/default.jpg`,
            reason: 'Requested size requires upscaling',
          },
        ],
        [
          'IIIF request rejected',
          { statusCode: 404, path: '/iiif/3/not-a-uuid/info.json', reason: 'Not Found' },
        ],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('adds CORS headers', async () => {
    const response = await request(`/iiif/3/${ID}/info.json`);
    expect(response.headers).toMatchObject({
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Credentials': 'false',
    });
  });
});

describe('IIIF Image API 2.1', () => {
  it('answers info.json with @id on the forwarded host', async () => {
    const response = await request(`/iiif/2/${ID}/info.json`);
    expect(response.statusCode).toBe(200);
    expect(json(response)).toMatchObject({
      '@id': `https://${HOST}/iiif/2/${ID}`,
      width: 1000,
      height: 1000,
    });
  });
});

describe('identifier resolution and errors', () => {
  it.each([
    ['a non-UUID identifier', '/iiif/3/not-a-uuid/info.json'],
    ['an uppercase UUID', `/iiif/3/${ID.toUpperCase()}/info.json`],
    ['an encoded traversal', '/iiif/3/..%2F..%2Fmasters%2Fsecret/info.json'],
  ])('answers 404 for %s without calling S3', async (_label, path) => {
    const response = await request(path);
    expect(response.statusCode).toBe(404);
    expect(s3.calls()).toHaveLength(0);
  });

  it.each([
    ['HeadObject 404', new NotFound({ $metadata: { httpStatusCode: 404 }, message: 'Not Found' })],
    ['HeadObject 403 (no ListBucket permission)', s3Error('AccessDenied', 403)],
  ])('maps %s to a 404 that names neither bucket nor key', async (_label, error) => {
    const other = '0199c4b2-7f3e-7a10-8c1d-2b3a4c5d6e7f';
    s3.on(HeadObjectCommand, { Key: pyramidKey(other) }).rejects(error);
    const response = await request(`/iiif/3/${other}/info.json`);
    expect(response.statusCode).toBe(404);
    expect(response.body).toBe('Not Found');
  });

  it('answers 500 without internals when S3 fails', async () => {
    s3.on(HeadObjectCommand).rejects(s3Error('InternalError', 500));
    const response = await request(`/iiif/3/${ID}/info.json`);
    expect(response.statusCode).toBe(500);
    expect(response.body).toBe('Internal Server Error');
    expect(String(response.body)).not.toContain(BUCKET);
  });

  it('ignores upstream preflight headers that would pick another S3 location', async () => {
    const response = await request(`/iiif/3/${ID}/info.json`, {
      'x-preflight-location': 's3://someone-elses-bucket/secret.tif',
      'x-preflight-dimensions': '{"width":1,"height":1}',
    });
    expect(response.statusCode).toBe(200);
    expect(json(response)).toMatchObject({ width: 1000, height: 1000 });
    expect(s3.commandCalls(HeadObjectCommand)[0]?.args[0].input.Bucket).toBe(BUCKET);
  });

  it('fails closed when the source bucket is not configured', async () => {
    delete process.env['sourceBucket'];
    try {
      const response = await request(`/iiif/3/${ID}/info.json`);
      expect(response.statusCode).toBe(500);
      expect(s3.calls()).toHaveLength(0);
    } finally {
      process.env['sourceBucket'] = BUCKET;
    }
  });
});

describe('service routes', () => {
  it('answers the version ping without touching S3', async () => {
    const response = await request('/iiif/3');
    expect(response).toMatchObject({ statusCode: 200, body: 'OK' });
    expect(s3.calls()).toHaveLength(0);
  });

  it('answers browser auto-fetches with 404', async () => {
    expect((await request('/favicon.ico')).statusCode).toBe(404);
  });

  it('answers CORS preflight requests with 204', async () => {
    const event = urlEvent(`/iiif/3/${ID}/info.json`);
    event.requestContext.http.method = 'OPTIONS';
    expect((await handleRequest(event, context)).statusCode).toBe(204);
  });
});

describe('streaming handler', () => {
  it('wraps the request handler for Lambda response streaming', async () => {
    // Outside Lambda, lambda-stream buffers the stream: the prelude, 8 NUL bytes, then the body.
    const invoke = handler as unknown as (
      event: LambdaEvent,
      context: Context,
    ) => Promise<{ body: string }>;
    const { body } = await invoke(urlEvent('/iiif/3'), context);
    const [prelude, payload] = body.split('\u0000'.repeat(8));
    expect(JSON.parse(prelude ?? '')).toMatchObject({ statusCode: 200 });
    expect(payload).toBe('OK');
  });
});
