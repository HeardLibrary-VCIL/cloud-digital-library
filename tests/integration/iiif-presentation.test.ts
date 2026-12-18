import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  addCollectionWork,
  createCollection,
  createDataApiDatabase,
  createWork,
  rowsOf,
  updateCollection,
  updateWork,
  type Database,
} from '@cdl/db';
import { sql } from 'drizzle-orm';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pyramidKey } from '../../packages/iiif-image/src/pairtree.js';
import { buildPyramid, validatorImage } from '../../packages/iiif-image/test/fixtures.js';
import { awsClientConfig, fetchWithRetry, stackOutputs, stageUnderTest } from './support/stage.js';

/**
 * Slice S7 done-when (build plan §6.13) against a deployed stage: IIIF Presentation 3 manifests
 * and collections through CloudFront (`/api/v1/iiif/*`) with ids on the CloudFront host, image
 * services that resolve, the official presentation validator, and a Mirador smoke test in
 * headless Chrome. A run-scoped work with two file sets (pyramids uploaded to the derivatives
 * bucket) and a collection are written over the Data API and deleted afterwards.
 */

const stage = stageUnderTest();
const run = `iiif${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;
const actor = { username: `integration-${run}` };
const s3 = new S3Client(awsClientConfig);
const repoRoot = join(import.meta.dirname, '..', '..');

let db: Database;
let connected = false;
let bucket: string;
let domain: string;
let directBase: string;
const ids: Record<string, string> = {};
const uploaded: string[] = [];

function required(outputs: Record<string, string>, key: string): string {
  const value = outputs[key];
  if (value === undefined || value === '') throw new Error(`Missing stack output ${key}`);
  return value;
}

/** GETs a URL; retries 503 (Aurora resuming) for up to ~90 s. */
async function get(url: string, headers: Record<string, string> = {}) {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetchWithRetry(url, { headers });
    if (response.status !== 503 || attempt >= 6) return response;
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
}

const edge = (path: string) => `https://${domain}${path}`;
const manifestPath = () => `/api/v1/iiif/manifests/${ids['work']}`;
const collectionPath = () => `/api/v1/iiif/collections/${ids['collection']}`;

interface Manifest {
  id: string;
  label: Record<string, string[]>;
  thumbnail: { id: string; service: { id: string }[] }[];
  partOf?: { id: string }[];
  items: {
    id: string;
    width: number;
    height: number;
    items: { items: { body: { id: string; service: { id: string }[] } }[] }[];
  }[];
}

async function addFileSet(workId: string, rank: number, label: string): Promise<string> {
  const [row] = rowsOf<{ id: string }>(
    await db.execute(sql`
      insert into file_sets (work_id, role, rank, accession_number, label, width, height, status)
      values (${workId}::uuid, 'A', ${rank}, ${`${run}-fs${rank}`}, ${label}, 1000, 1000, 'complete')
      returning id::text as id
    `),
  );
  if (row === undefined) throw new Error('file set insert returned no row');
  const key = pyramidKey(row.id);
  await db.execute(sql`update file_sets set pyramid_key = ${key} where id = ${row.id}::uuid`);
  const pyramid = await buildPyramid(validatorImage());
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
  return row.id;
}

beforeAll(async () => {
  const [data, api, edgeOutputs] = await Promise.all([
    stackOutputs(stage, 'Data'),
    stackOutputs(stage, 'Api'),
    stackOutputs(stage, 'Edge'),
  ]);
  bucket = required(data, 'DerivativesBucketName');
  domain = required(edgeOutputs, 'DistributionDomainName');
  directBase = required(api, 'PublicApiUrl');
  expect(required(edgeOutputs, 'IiifPresentationBaseUrl')).toBe(`https://${domain}/api/v1/iiif`);
  db = createDataApiDatabase(
    {
      resourceArn: required(data, 'ClusterArn'),
      secretArn: required(data, 'SecretArn'),
      database: required(data, 'DatabaseName'),
    },
    { timeoutMs: 100_000, clientConfig: awsClientConfig },
  );
  await db.execute(sql`select 1`);
  connected = true;

  const work = await createWork(
    db,
    {
      accessionNumber: `${run}-work`,
      behavior: 'paged',
      visibility: 'public',
      mods: {
        titleInfo: [{ title: `Letter ${run}` }],
        name: [{ namePart: 'Smith, Jane', role: ['aut'] }],
        originInfo: { dateCreated: '1898' },
        abstract: ['A two-page letter.'],
        language: ['eng'],
        accessCondition: [
          { type: 'use and reproduction', uri: 'http://rightsstatements.org/vocab/NoC-US/1.0/' },
        ],
      },
    },
    actor,
  );
  ids['work'] = work.id;
  ids['page1'] = await addFileSet(work.id, 1, 'Page 1');
  ids['page2'] = await addFileSet(work.id, 2, 'Page 2');
  await updateWork(db, work.id, 1, { published: true }, actor);

  const hidden = await createWork(
    db,
    {
      accessionNumber: `${run}-private`,
      visibility: 'private',
      mods: { titleInfo: [{ title: 'Hidden' }] },
    },
    actor,
  );
  ids['private'] = hidden.id;

  const collection = await createCollection(
    db,
    { slug: `${run}-letters`, title: `Letters ${run}`, published: true, visibility: 'public' },
    actor,
  );
  ids['collection'] = collection.id;
  await addCollectionWork(db, collection.id, work.id, undefined, actor);
  await addCollectionWork(db, collection.id, hidden.id, undefined, actor);
  await updateCollection(db, collection.id, 1, { representativeWorkId: work.id }, actor);
}, 240_000);

afterAll(async () => {
  await Promise.all(
    uploaded.map((Key) => s3.send(new DeleteObjectCommand({ Bucket: bucket, Key }))),
  );
  if (!connected) return;
  await db.execute(sql`delete from works where accession_number like ${`${run}-%`}`);
  await db.execute(sql`delete from collections where slug like ${`${run}-%`}`);
  const all = [ids['work'], ids['private'], ids['collection']].filter((id) => id !== undefined);
  if (all.length > 0) {
    await db.execute(
      sql`delete from outbox where aggregate_id in (${sql.join(
        all.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`,
    );
  }
}, 180_000);

describe(`IIIF Presentation 3 on ${stage}`, () => {
  let manifest: Manifest;

  it('serves the manifest through CloudFront as JSON-LD, cached 5 minutes, with CORS', async () => {
    const response = await get(edge(manifestPath()), { origin: 'https://example.org' });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(
      'application/ld+json;profile="http://iiif.io/api/presentation/3/context.json"',
    );
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('strict-transport-security')).toMatch(/max-age=63072000/);
    manifest = (await response.json()) as Manifest;
    expect(manifest.id).toBe(edge(manifestPath()));
    expect(manifest.label).toEqual({ none: [`Letter ${run}`] });
    expect(manifest.partOf?.map((ref) => ref.id)).toEqual([edge(collectionPath())]);
    expect(manifest.items.map((canvas) => canvas.id)).toEqual([
      `${edge(manifestPath())}/canvas/${ids['page1']}`,
      `${edge(manifestPath())}/canvas/${ids['page2']}`,
    ]);
  });

  it('points every image at the stage IIIF image service, which serves it', async () => {
    const body = manifest.items[0]?.items[0]?.items[0]?.body;
    const service = body?.service[0]?.id ?? '';
    expect(service).toBe(edge(`/iiif/3/${ids['page1']}`));
    const info = await get(`${service}/info.json`);
    expect(info.status).toBe(200);
    expect(await info.json()).toMatchObject({ id: service, width: 1000, height: 1000 });
    const thumbnail = await get(manifest.thumbnail[0]?.id ?? '');
    expect(thumbnail.status).toBe(200);
    expect(await sharp(Buffer.from(await thumbnail.arrayBuffer())).metadata()).toMatchObject({
      format: 'jpeg',
      width: 300,
      height: 300,
    });
  });

  it('caches manifests at the edge, keyed on the host the function forwards', async () => {
    let hit = false;
    for (let attempt = 0; attempt < 5 && !hit; attempt += 1) {
      hit = /Hit from cloudfront/i.test(
        (await get(edge(manifestPath()))).headers.get('x-cache') ?? '',
      );
    }
    expect(hit).toBe(true);
    // A viewer cannot choose the host in the ids: the function overwrites X-Forwarded-Host.
    const spoofed = await get(edge(manifestPath()), { 'x-forwarded-host': 'evil.example' });
    expect(((await spoofed.json()) as Manifest).id).toBe(edge(manifestPath()));
  });

  it('builds ids on the API host when called on the HTTP API directly', async () => {
    const response = await get(`${directBase}/iiif/manifests/${ids['work']}`);
    expect(response.status).toBe(200);
    expect(((await response.json()) as Manifest).id).toBe(
      `${directBase}/iiif/manifests/${ids['work']}`,
    );
  });

  it('serves the collection with its public members only', async () => {
    const response = await get(edge(collectionPath()));
    expect(response.status).toBe(200);
    const collection = (await response.json()) as {
      id: string;
      thumbnail: { id: string }[];
      items: { id: string; type: string }[];
    };
    expect(collection.id).toBe(edge(collectionPath()));
    expect(collection.items).toEqual([
      expect.objectContaining({ id: edge(manifestPath()), type: 'Manifest' }),
    ]);
    expect(collection.thumbnail[0]?.id).toContain(`/iiif/3/${ids['page1']}/`);
  });

  it('answers 404 for a private work', async () => {
    expect((await get(edge(`/api/v1/iiif/manifests/${ids['private']}`))).status).toBe(404);
  });

  it('passes the official IIIF presentation validator (manifest and collection)', () => {
    const validator = spawnSync(
      join(repoRoot, 'scripts', 'presentation-validator.sh'),
      [edge(manifestPath()), edge(collectionPath())],
      { encoding: 'utf8', timeout: 600_000 },
    );
    const output = `${validator.stdout}\n${validator.stderr}`;
    console.log(output);
    expect(validator.status, output).toBe(0);
  });

  it('opens in Mirador: manifest, image service, deep-zoom tiles and thumbnails load', async () => {
    const harness = readFileSync(join(import.meta.dirname, 'support', 'mirador.html'));
    let received: (report: string) => void = () => undefined;
    const reported = new Promise<string>((resolve) => (received = resolve));
    // Serves the harness and receives its report (POST /report), in real time.
    const server: Server = createServer((request, response) => {
      if (request.method === 'POST' && request.url === '/report') {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (chunk: string) => (body += chunk));
        request.on('end', () => {
          response.writeHead(204).end();
          received(body);
        });
        return;
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(harness);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const profile = mkdtempSync(join(tmpdir(), 'cdl-mirador-'));
    const chrome = spawn(
      chromePath(),
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        `--user-data-dir=${profile}`,
        '--window-size=1280,900',
        `http://127.0.0.1:${port}/?manifest=${encodeURIComponent(edge(manifestPath()))}`,
      ],
      { stdio: 'ignore' },
    );
    const exited = new Promise((resolve) => chrome.on('close', resolve));
    try {
      // The harness itself reports a timeout after 60 s.
      const smoke = await Promise.race([
        reported,
        new Promise<string>((resolve) =>
          setTimeout(() => {
            resolve('{"status":"no report"}');
          }, 120_000),
        ),
      ]);
      console.log(`Mirador smoke: ${smoke}`);
      expect(JSON.parse(smoke), smoke).toMatchObject({ status: 'ok', canvases: 2 });
    } finally {
      chrome.kill();
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
      server.close();
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    }
  }, 180_000);
});

/** Chrome or Chromium for the Mirador smoke test: CHROME_PATH, else the usual install places. */
function chromePath(): string {
  const candidates = [
    process.env['CHROME_PATH'],
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].filter((path): path is string => path !== undefined && path !== '');
  const found = candidates.find((path) => existsSync(path));
  if (found === undefined) {
    throw new Error('The Mirador smoke test needs Chrome or Chromium; set CHROME_PATH.');
  }
  return found;
}
