/**
 * Seeds and drives a long-lived stage (`demo`, or `share` with `--stage share`) through the
 * product's own paths (docs/demo):
 * staff users in its pool, sample images from the Library of Congress turned into TIFF masters,
 * a batch ingest of demo/seed/sheet.csv over the Admin API, then collections and publishing.
 *
 * Usage (after signing in to the stage's deployment profile from cdl.local.json, e.g.
 *   `aws sso login --sso-session <SSO_SESSION>`; every command that calls AWS runs
 *   scripts/aws-guard.sh for its stage first):
 *   npm run demo -- users   [--stage demo] [--reset]   create/refresh staff users -> .demo-credentials
 *   npm run demo -- fetch                              download + convert images (.cache/demo-seed, demo/live/files)
 *   npm run demo -- seed    [--stage demo] [--refresh]  ingest the seed batch, collections, publish
 *                                                      (--refresh: re-add members, rebuilding their search documents)
 *   npm run demo -- media   [--stage demo]             download, ingest and publish the video and audio
 *                                                      of demo/media/ (MediaConvert), and their collection
 *   npm run demo -- video-fetch                        download and check the films of demo/video/, make
 *                                                      Smoke Jumpers' access copy (ffmpeg; .cache/demo-seed/video)
 *   npm run demo -- video   [--stage demo] [--dry-run]  ingest batch A and batch B of demo/video/, publish
 *                                                      them, and their collection (--dry-run: check the
 *                                                      sheets, sources, collection and queries, and any
 *                                                      fetched files, without AWS)
 *   npm run demo -- token   [--stage demo] [--user <stage>-editor]   print an access token
 *   npm run demo -- wake    [--stage demo]             resume Aurora and wait until search answers
 *   npm run demo -- reset   [--stage demo]             after a demo: delete the live batch's works,
 *                                                      restore seeded records, page order, collections
 *   npm run demo -- ui-batch                           the seed batch under fresh accession numbers in
 *                                                      demo/ui-batch/, to upload by hand in the staff UI
 *   npm run demo -- batch   --dir <dir> --key <key> --label <label> [--collection <file.json>]
 *                           [--members <file.json>] [--transcribe] [--stage demo] [--user <stage>-editor]
 *                                                      ingest any batch folder (sheet.csv, files/), e.g.
 *                                                      a converted LUNA export (packages/importers), then
 *                                                      publish its public works and gather them in the
 *                                                      collection: the works --members lists (a JSON
 *                                                      array, in order; those already ingested) or else
 *                                                      the batch's own; --transcribe approves it with
 *                                                      processing.transcribe (its video and audio are
 *                                                      transcribed; off by default)
 *
 * Every step is idempotent: run `seed` again and it only does what is missing. Each stage has its
 * own staff, `<stage>-admin`, `<stage>-editor` and `<stage>-viewer` (`demo-admin` on demo).
 */
import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminGetUserCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
  UserNotFoundException,
} from '@aws-sdk/client-cognito-identity-provider';
import { fromIni } from '@aws-sdk/credential-providers';
import type { IngestWork, ValidatedRow } from '@cdl/db';
import { readIngestSheet, validateRows, type ValidationFacts } from '@cdl/ingest';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadDeploymentTarget } from '../infra/lib/deployment-target.js';
import { stackName } from '../infra/lib/stages.js';
import { srpSignIn } from './lib/cognito-srp.js';
import { stackOutputs } from './lib/stack-outputs.js';

const REPO = join(import.meta.dirname, '..');
const DEMO = join(REPO, 'demo');
const CACHE = join(REPO, '.cache', 'demo-seed');
const CREDENTIALS = join(REPO, '.demo-credentials');
/** Longest edge of the TIFF masters made from the downloads: big enough to zoom, quick to upload. */
const MAX_EDGE = 3000;
const SEED_BATCH_KEY = 'demo-seed-v1';
const MEDIA_BATCH_KEY = 'demo-media-v1';
/** The video and audio works of demo/media/ (S16c). */
export const MEDIA_WORKS = /^MED-\d{4}$/;
/** Prefix of the UI batch's accession numbers, so they do not collide with the seeded works. */
export const UI_BATCH_PREFIX = 'UIBATCH-';
const LIVE_WORKS = ['PHC-0013', 'PHC-0014', 'PHC-0015', 'PHC-0016'];
const USER_AGENT = 'cdl-demo-seed/1.0 (Cloud Digital Library demo; sample images)';
/** The films of demo/video/ (transcript search): VID-0001 to VID-0005. */
export const VIDEO_WORKS = /^VID-\d{4}$/;
/** demo/video/'s two batches: narrated films (transcribed) and the silent film (not). */
export const VIDEO_BATCHES = {
  'batch-a': { key: 'demo-video-a-v1', label: 'Demo video: narrated films', transcribe: true },
  'batch-b': { key: 'demo-video-b-v1', label: 'Demo video: silent film', transcribe: false },
} as const;
export type VideoBatch = keyof typeof VIDEO_BATCHES;
const VIDEO_CACHE = join(CACHE, 'video');
/** How far a file's duration may be from the one recorded in demo/video/sources.json. */
const DURATION_TOLERANCE_SECONDS = 1;

/** SDK client settings for a stage's deployment target (cdl.local.json). */
function aws(stage: string) {
  const target = loadDeploymentTarget(stage);
  return { region: target.region, credentials: fromIni({ profile: target.profile }) };
}

/** The staff users of a stage, one per group. */
export function staffOf(stage: string): { username: string; group: string }[] {
  return ['admin', 'editor', 'viewer'].map((group) => ({ username: `${stage}-${group}`, group }));
}

export interface Source {
  readonly item: string;
  readonly title: string;
  readonly download: string;
  readonly rights: string;
}

export interface DemoCollection {
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly published: boolean;
  readonly featured: boolean;
  readonly representative: string;
  readonly works: readonly string[];
}

export function loadSources(): Record<string, Source> {
  return JSON.parse(readFileSync(join(DEMO, 'sources.json'), 'utf8')) as Record<string, Source>;
}

export function loadCollections(folder: 'seed' | 'media' | 'video' = 'seed'): DemoCollection[] {
  return JSON.parse(
    readFileSync(join(DEMO, folder, 'collections.json'), 'utf8'),
  ) as DemoCollection[];
}

/** demo/media/sources.json: each video and audio file's catalog record and download. */
export function loadMediaSources(): Record<string, Source> {
  return JSON.parse(readFileSync(join(DEMO, 'media', 'sources.json'), 'utf8')) as Record<
    string,
    Source
  >;
}

/** A film of demo/video/: its catalog record, download, rights evidence and expected file. */
export interface VideoSource extends Source {
  readonly work: string;
  readonly batch: VideoBatch;
  /** Where the rights statement comes from, quoted. */
  readonly evidence: readonly string[];
  /** The download's size in bytes, MD5 (when the source publishes one) and duration. */
  readonly bytes: number;
  readonly md5?: string;
  readonly seconds: number;
  /** Ingest a copy made with these ffmpeg output options instead of the download itself. */
  readonly accessCopy?: {
    readonly why: string;
    readonly ffmpeg: readonly string[];
    readonly maxBytes: number;
  };
}

/** demo/video/sources.json, by file name. */
export function loadVideoSources(): Record<string, VideoSource> {
  return JSON.parse(readFileSync(join(DEMO, 'video', 'sources.json'), 'utf8')) as Record<
    string,
    VideoSource
  >;
}

/** A demo query of demo/video/queries.json and where in its film the answer is (mm:ss). */
export interface VideoQuery {
  readonly work: string;
  readonly query: string;
  readonly kind: string;
  readonly at?: string;
  readonly until?: string;
  readonly quote?: string;
  readonly approximate?: boolean;
  readonly note?: string;
}

export function loadVideoQueries(): VideoQuery[] {
  return JSON.parse(readFileSync(join(DEMO, 'video', 'queries.json'), 'utf8')) as VideoQuery[];
}

/** The `filename` column of an ingest sheet, in sheet order. */
export function sheetFiles(csv: string): string[] {
  const sheet = readIngestSheet(csv);
  if (!sheet.ok) throw new Error(JSON.stringify(sheet.issues));
  return sheet.rows.map((row) => row.extras['filename'] ?? '');
}

/**
 * Validates a sheet with the real row rules, as if every file it names were uploaded: TIFFs, or
 * with `types` the media type of each extension (caption files read as WebVTT).
 */
export function validateSheet(
  csv: string,
  types: Readonly<Record<string, string>> = {},
): ValidatedRow[] {
  const sheet = readIngestSheet(csv);
  if (!sheet.ok) throw new Error(JSON.stringify(sheet.issues));
  const paths = batchFiles(csv);
  const typeOf = (path: string) => types[path.split('.').pop() ?? ''] ?? 'image/tiff';
  const facts: ValidationFacts = {
    files: new Map(paths.map((path) => [path, { key: path, size: 1, etag: '"x"' }])),
    types: new Map(paths.map((path) => [path, { mime: typeOf(path), source: 'content' as const }])),
    webvtt: new Map(paths.map((path) => [path, typeOf(path) === 'text/vtt'])),
    conflicts: {
      existingWorks: new Set(),
      existingFileSets: new Set(),
      reservedWorks: new Set(),
      reservedFileSets: new Set(),
    },
    ingestibleWorkTypes: ['image', 'video', 'audio', 'document'],
  };
  return validateRows(sheet.rows, facts);
}

interface SeedWork {
  readonly work: IngestWork;
  /** Access file accession numbers in sheet order. */
  readonly files: string[];
}

/** The seeded works as demo/seed/sheet.csv describes them, by accession number. */
function seedWorks(): Map<string, SeedWork> {
  const works = new Map<string, SeedWork>();
  for (const row of validateSheet(readFileSync(join(DEMO, 'seed', 'sheet.csv'), 'utf8'))) {
    const accession = row.data.workAccessionNumber ?? '';
    const file = row.data.fileAccessionNumber ?? '';
    const known = works.get(accession);
    if (known !== undefined) known.files.push(file);
    else if (row.data.work !== undefined)
      works.set(accession, { work: row.data.work, files: [file] });
  }
  return works;
}

/** JSON with object keys sorted, to compare records regardless of key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
}

// ---------------------------------------------------------------------------------------------
// Stage, credentials, API

interface Stage {
  readonly name: string;
  readonly userPoolId: string;
  readonly clientId: string;
  readonly uiUrl: string;
  readonly publicApi: string;
}

async function outputs(stage: string, name: string): Promise<Record<string, string>> {
  const values = await stackOutputs(stage, name);
  if (values === undefined) throw new Error(`${stackName({ name: stage }, name)} is not deployed`);
  return values;
}

async function loadStage(name: string): Promise<Stage> {
  const [data, edge] = await Promise.all([outputs(name, 'Data'), outputs(name, 'Edge')]);
  const need = (o: Record<string, string>, key: string) => {
    const value = o[key];
    if (value === undefined || value === '') throw new Error(`stack output ${key} missing`);
    return value;
  };
  return {
    name,
    userPoolId: need(data, 'UserPoolId'),
    clientId: need(data, 'AdminUiClientId'),
    uiUrl: need(edge, 'AdminUiUrl').replace(/\/$/, ''),
    publicApi: need(edge, 'PublicApiBaseUrl').replace(/\/$/, ''),
  };
}

type Credentials = Record<string, Record<string, { password: string; group: string }>>;

function readCredentials(): Credentials {
  if (!existsSync(CREDENTIALS)) return {};
  return JSON.parse(readFileSync(CREDENTIALS, 'utf8')) as Credentials;
}

function passwordOf(stage: string, username: string): string {
  const password = readCredentials()[stage]?.[username]?.password;
  if (password === undefined) {
    throw new Error(`No password for ${username} in .demo-credentials; run: npm run demo -- users`);
  }
  return password;
}

async function accessToken(stage: Stage, username: string): Promise<string> {
  const tokens = await srpSignIn({
    region: loadDeploymentTarget(stage.name).region,
    userPoolId: stage.userPoolId,
    clientId: stage.clientId,
    username,
    password: passwordOf(stage.name, username),
  });
  return tokens.accessToken;
}

class Api {
  constructor(
    private readonly base: string,
    private readonly token: string,
  ) {}

  // T is the caller's claim about the JSON body (a cast, as the integration tests' helpers do).
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  async call<T>(
    method: string,
    path: string,
    options: { body?: unknown; ifMatch?: string; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; etag: string | null; body: T }> {
    for (let attempt = 1; ; attempt += 1) {
      const response = await fetch(`${this.base}/api/admin/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(options.ifMatch !== undefined ? { 'if-match': options.ifMatch } : {}),
          ...options.headers,
        },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });
      // 503 while Aurora resumes (Retry-After); retry a few times.
      if ((response.status === 503 || response.status === 504) && attempt < 8) {
        await sleep(Number(response.headers.get('retry-after') ?? '5') * 1000);
        continue;
      }
      const text = await response.text();
      if (response.status >= 400) {
        throw new Error(`${method} ${path}: ${String(response.status)} ${text}`);
      }
      return {
        status: response.status,
        etag: response.headers.get('etag'),
        body: (text === '' ? undefined : JSON.parse(text)) as T,
      };
    }
  }

  /** Every item of a cursor-paged list. */
  async all<T>(path: string): Promise<T[]> {
    const items: T[] = [];
    let cursor: string | null = null;
    do {
      const separator = path.includes('?') ? '&' : '?';
      const page: { body: { items: T[]; nextCursor: string | null } } = await this.call(
        'GET',
        `${path}${separator}limit=100${cursor !== null ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      items.push(...page.body.items);
      cursor = page.body.nextCursor;
    } while (cursor !== null);
    return items;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------
// users

async function users(stage: Stage, reset: boolean): Promise<void> {
  const cognito = new CognitoIdentityProviderClient(aws(stage.name));
  const credentials = readCredentials();
  const mine = (credentials[stage.name] ??= {});
  for (const { username, group } of staffOf(stage.name)) {
    let exists = true;
    try {
      await cognito.send(
        new AdminGetUserCommand({ UserPoolId: stage.userPoolId, Username: username }),
      );
    } catch (error) {
      if (!(error instanceof UserNotFoundException)) throw error;
      exists = false;
    }
    if (!exists) {
      await cognito.send(
        new AdminCreateUserCommand({
          UserPoolId: stage.userPoolId,
          Username: username,
          MessageAction: 'SUPPRESS',
          UserAttributes: [
            { Name: 'email', Value: `${username}@example.invalid` },
            { Name: 'email_verified', Value: 'true' },
          ],
        }),
      );
    }
    if (!exists || reset || mine[username] === undefined) {
      // 12+ characters with upper, lower, digit and symbol, as the pool requires.
      const password = `Cu-${randomBytes(9).toString('base64url')}-4z`;
      await cognito.send(
        new AdminSetUserPasswordCommand({
          UserPoolId: stage.userPoolId,
          Username: username,
          Password: password,
          Permanent: true,
        }),
      );
      mine[username] = { password, group };
    }
    await cognito.send(
      new AdminAddUserToGroupCommand({
        UserPoolId: stage.userPoolId,
        Username: username,
        GroupName: group,
      }),
    );
    console.log(`users: ${username} (${group}) ${exists ? 'exists' : 'created'}`);
  }
  writeFileSync(CREDENTIALS, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 });
  console.log(`users: passwords in ${CREDENTIALS} (gitignored); sign in at ${stage.uiUrl}/`);
}

// ---------------------------------------------------------------------------------------------
// fetch

async function download(url: string, target: string): Promise<void> {
  if (existsSync(target) && statSync(target).size > 0) return;
  mkdirSync(dirname(target), { recursive: true });
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, { headers: { 'user-agent': USER_AGENT } });
      if (!response.ok || response.body === null)
        throw new Error(`${String(response.status)} for ${url}`);
      // Streamed to disk: the films run to 2 GB.
      await pipeline(
        Readable.fromWeb(response.body as WebReadableStream<Uint8Array>),
        createWriteStream(`${target}.part`),
      );
      renameSync(`${target}.part`, target);
      return;
    } catch (error) {
      if (attempt >= 4) throw error;
      await sleep(attempt * 5000);
    }
  }
}

async function fetchImages(): Promise<void> {
  const { default: sharp } = await import('sharp');
  const sources = Object.entries(loadSources());
  let done = 0;
  for (const [path, source] of sources) {
    const original = join(
      CACHE,
      'originals',
      `${path}${source.download.endsWith('.jpg') ? '.jpg' : '.orig.tif'}`,
    );
    const master = join(CACHE, 'files', path);
    await download(source.download, original);
    if (!existsSync(master)) {
      mkdirSync(dirname(master), { recursive: true });
      await sharp(original, { limitInputPixels: 1_000_000_000 })
        .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
        .removeAlpha()
        .toColourspace('srgb')
        .tiff({ compression: 'lzw', predictor: 'horizontal' })
        .toFile(`${master}.part`);
      renameSync(`${master}.part`, master);
    }
    if (path.startsWith('live/')) {
      const target = join(DEMO, 'live', 'files', path.slice('live/'.length));
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(master, target);
    }
    done += 1;
    console.log(`fetch: ${String(done)}/${String(sources.length)} ${path}`);
  }
  console.log(`fetch: seed masters in ${join(CACHE, 'files', 'seed')}; live batch in demo/live/`);
}

// ---------------------------------------------------------------------------------------------
// ui-batch

/** An ingest sheet with `prefix` before every work and file accession number (the first two columns). */
export function prefixAccessions(csv: string, prefix: string): string {
  const [header = '', ...rows] = csv.split('\r\n');
  return [
    header,
    ...rows.map((row) =>
      row === '' ? row : row.replace(/^([^,]+),([^,]+),/, `${prefix}$1,${prefix}$2,`),
    ),
  ].join('\r\n');
}

/**
 * Writes demo/ui-batch/ (gitignored): the seed sheet with fresh accession numbers and the seed's
 * masters under files/, laid out as the batch screens take them (the folder picker drops the
 * chosen folder's own name), so it validates and ingests on a stage that already holds the seed.
 */
function uiBatch(): void {
  const target = join(DEMO, 'ui-batch');
  const csv = readFileSync(join(DEMO, 'seed', 'sheet.csv'), 'utf8');
  const paths = sheetFiles(csv);
  const missing = paths.find((path) => !existsSync(join(CACHE, 'files', 'seed', path)));
  if (missing !== undefined)
    throw new Error(
      `run \`npm run demo -- fetch\` first (missing ${join(CACHE, 'files', 'seed', missing)})`,
    );
  for (const path of paths) {
    const file = join(target, 'files', path);
    mkdirSync(dirname(file), { recursive: true });
    copyFileSync(join(CACHE, 'files', 'seed', path), file);
  }
  writeFileSync(join(target, 'sheet.csv'), prefixAccessions(csv, UI_BATCH_PREFIX));
  console.log(`ui-batch: ${String(paths.length)} files and sheet.csv in ${target}`);
}

// ---------------------------------------------------------------------------------------------
// seed

interface Batch {
  id: string;
  status: string;
  version: number;
  rowCount: number;
  errorCount: number;
}
interface Upload {
  url: string;
  headers: Record<string, string>;
}
interface WorkSummary {
  id: string;
  accessionNumber: string;
}
interface Work {
  id: string;
  accessionNumber: string;
  visibility: string;
  published: boolean;
  mods: unknown;
  version: number;
}
interface FileSet {
  id: string;
  role: string;
  accessionNumber: string;
}
interface Collection {
  id: string;
  slug: string;
  published: boolean;
  featured: boolean;
  representativeWorkId: string | null;
  version: number;
}

const FINAL = ['completed', 'completed_with_errors', 'failed'];

async function poll(api: Api, id: string, until: (batch: Batch) => boolean): Promise<Batch> {
  let last = '';
  for (;;) {
    const { body } = await api.call<Batch>('GET', `/batches/${id}`);
    if (body.status !== last) console.log(`seed: batch ${id} is ${body.status}`);
    last = body.status;
    if (until(body)) return body;
    await sleep(5000);
  }
}

/** A batch the demo ingests: its idempotency key, label, sheet and where each named file is. */
interface DemoBatch {
  readonly key: string;
  readonly label: string;
  readonly sheet: string;
  readonly file: (path: string) => string;
  readonly contentType: (path: string) => string;
  /** The command that puts the files in place. */
  readonly fetch: string;
  /** Transcribe the batch's video and audio (`processing.transcribe` at approval). */
  readonly transcribe?: boolean;
}

/**
 * The approval request of a batch: its version, and `processing.transcribe` when asked for
 * (otherwise no body, so the batch takes the API's defaults: nothing transcribed).
 */
export function approveRequest(
  version: number,
  transcribe = false,
): { ifMatch: string; body?: { processing: { transcribe: boolean } } } {
  return {
    ifMatch: `"${String(version)}"`,
    ...(transcribe ? { body: { processing: { transcribe: true } } } : {}),
  };
}

const SEED_BATCH: DemoBatch = {
  key: SEED_BATCH_KEY,
  label: 'Demo seed: photochroms, WPA posters, children’s books',
  sheet: join(DEMO, 'seed', 'sheet.csv'),
  file: (path) => join(CACHE, 'files', 'seed', path),
  contentType: () => 'image/tiff',
  fetch: 'fetch',
};

export const MEDIA_TYPES: Record<string, string> = {
  mp4: 'video/mp4',
  mp3: 'audio/mpeg',
  vtt: 'text/vtt',
};

const MEDIA_BATCH: DemoBatch = {
  key: MEDIA_BATCH_KEY,
  label: 'Demo media: Theodore Roosevelt, 1912 (film and sound)',
  sheet: join(DEMO, 'media', 'sheet.csv'),
  // Caption files are in the repository; the recordings are downloaded.
  file: (path) => (path.endsWith('.vtt') ? join(DEMO, 'media', path) : join(CACHE, 'media', path)),
  contentType: (path) => MEDIA_TYPES[path.split('.').pop() ?? ''] ?? 'application/octet-stream',
  fetch: 'media',
};

/** The files a sheet names, with each caption file it names. */
function batchFiles(csv: string): string[] {
  const sheet = readIngestSheet(csv);
  if (!sheet.ok) throw new Error(JSON.stringify(sheet.issues));
  return sheet.rows.flatMap((row) =>
    [row.extras['filename'] ?? '', row.extras['captions'] ?? ''].filter((path) => path !== ''),
  );
}

async function ingestBatch(api: Api, spec: DemoBatch): Promise<void> {
  const created = await api.call<Batch>('POST', '/batches', {
    body: { label: spec.label },
    headers: { 'idempotency-key': spec.key },
  });
  let batch = created.body;
  if (FINAL.includes(batch.status) || ['approved', 'processing'].includes(batch.status)) {
    batch = await poll(api, batch.id, (b) => FINAL.includes(b.status));
    console.log(`seed: batch ${batch.id} already ${batch.status}`);
    return;
  }
  const sheet = readFileSync(spec.sheet);
  const paths = batchFiles(sheet.toString('utf8'));
  const files = paths.map((path) => ({ path, file: spec.file(path) }));
  const missing = files.filter((f) => !existsSync(f.file));
  if (missing.length > 0)
    throw new Error(
      `run \`npm run demo -- ${spec.fetch}\` first (missing ${missing[0]?.file ?? ''})`,
    );

  // Presigned URLs last 15 minutes: ask for a few at a time, just before uploading them.
  const group = 4;
  for (let index = 0; index < files.length; index += group) {
    const slice = files.slice(index, index + group);
    const { body: uploads } = await api.call<{ sheet: Upload | null; files: Upload[] }>(
      'POST',
      `/batches/${batch.id}/uploads`,
      {
        body: {
          ...(index === 0 ? { sheet: { size: sheet.byteLength } } : {}),
          files: slice.map((f) => ({
            path: f.path,
            contentType: spec.contentType(f.path),
            size: statSync(f.file).size,
          })),
        },
      },
    );
    const puts: [Upload, Uint8Array][] = slice.map((f, i) => {
      const target = uploads.files[i];
      if (target === undefined) throw new Error('missing upload URL');
      return [target, new Uint8Array(readFileSync(f.file))];
    });
    if (uploads.sheet !== null) puts.push([uploads.sheet, new Uint8Array(sheet)]);
    await Promise.all(
      puts.map(async ([target, body]) => {
        const response = await fetch(target.url, { method: 'PUT', headers: target.headers, body });
        if (!response.ok)
          throw new Error(`upload: ${String(response.status)} ${await response.text()}`);
      }),
    );
    console.log(
      `seed: uploaded ${String(Math.min(index + group, files.length))}/${String(files.length)} files`,
    );
  }

  await api.call('POST', `/batches/${batch.id}/validate`);
  batch = await poll(api, batch.id, (b) => b.status !== 'validating');
  if (batch.status !== 'valid') {
    const { body } = await api.call<unknown>('GET', `/batches/${batch.id}/rows?status=invalid`);
    throw new Error(`${spec.sheet} is ${batch.status}: ${JSON.stringify(body)}`);
  }
  await api.call(
    'POST',
    `/batches/${batch.id}/approve`,
    approveRequest(batch.version, spec.transcribe),
  );
  batch = await poll(api, batch.id, (b) => FINAL.includes(b.status));
  if (batch.status !== 'completed') {
    throw new Error(`${spec.label} ended ${batch.status} (${String(batch.errorCount)} errors)`);
  }
}

/** What `organize` publishes and arranges: the seed's works and collections, or the media's. */
interface Arrangement {
  /** The works to publish (a RegExp or a set's test), by accession number. */
  readonly works: { test(accession: string): boolean };
  readonly collections: readonly DemoCollection[];
}

const SEED_ARRANGEMENT: Arrangement = {
  works: /^(PHC|WPA|RBK)-00(0\d|1[0-2])$/,
  collections: loadCollections(),
};

async function organize(
  api: Api,
  refresh: boolean,
  prune = false,
  arrangement: Arrangement = SEED_ARRANGEMENT,
): Promise<void> {
  const summaries = await api.all<WorkSummary>('/works');
  const ids = new Map(summaries.map((w) => [w.accessionNumber, w.id]));
  const id = (accession: string) => {
    const value = ids.get(accession);
    if (value === undefined) throw new Error(`work ${accession} not found`);
    return value;
  };

  let published = 0;
  for (const summary of summaries) {
    if (!arrangement.works.test(summary.accessionNumber)) continue;
    const { body: work } = await api.call<Work>('GET', `/works/${summary.id}`);
    if (work.visibility === 'public' && !work.published) {
      await api.call('PATCH', `/works/${work.id}`, {
        body: { published: true },
        ifMatch: `"${String(work.version)}"`,
      });
      published += 1;
    }
  }
  console.log(`seed: published ${String(published)} works`);

  const existing = new Map((await api.all<Collection>('/collections')).map((c) => [c.slug, c]));
  for (const spec of arrangement.collections) {
    let collection = existing.get(spec.slug);
    // Created published, so each work's search document lists the collection as it joins
    // (publishing later reaches members too, up to MAX_INLINE_FANOUT of them, before S11).
    const created = collection === undefined;
    collection ??= (
      await api.call<Collection>('POST', '/collections', {
        body: {
          slug: spec.slug,
          title: spec.title,
          description: spec.description,
          visibility: 'public',
          published: spec.published,
          featured: spec.featured,
        },
      })
    ).body;
    const current = (await api.call<Collection>('GET', `/collections/${collection.id}`)).body;
    const stale = !created && (refresh || current.published !== spec.published);
    if (current.published !== spec.published || current.featured !== spec.featured) {
      await api.call('PATCH', `/collections/${collection.id}`, {
        body: { published: spec.published, featured: spec.featured },
        ifMatch: `"${String(current.version)}"`,
      });
    }
    const member = (accession: string) => `/collections/${collection.id}/works/${id(accession)}`;
    if (prune) {
      const wanted = new Set(spec.works);
      for (const extra of await api.all<WorkSummary>(`/works?f.collection=${collection.id}`)) {
        if (wanted.has(extra.accessionNumber)) continue;
        await api.call('DELETE', `/collections/${collection.id}/works/${extra.id}`);
        console.log(`reset: removed ${extra.accessionNumber} from ${spec.slug}`);
      }
    }
    if (stale) {
      // Joining again rebuilds each work's document (and with it the collection facet).
      for (const accession of spec.works) {
        await api.call('DELETE', member(accession)).catch(() => undefined);
      }
    }
    for (const [index, accession] of spec.works.entries()) {
      await api.call('PUT', member(accession), { body: { position: index + 1 } });
    }
    const latest = (await api.call<Collection>('GET', `/collections/${collection.id}`)).body;
    const representativeWorkId = id(spec.representative);
    if (latest.representativeWorkId !== representativeWorkId) {
      await api.call('PATCH', `/collections/${collection.id}`, {
        body: { representativeWorkId },
        ifMatch: `"${String(latest.version)}"`,
      });
    }
    console.log(`seed: collection ${spec.slug} (${String(spec.works.length)} works)`);
  }
}

async function seed(stage: Stage, refresh: boolean): Promise<void> {
  await wake(stage);
  const api = new Api(stage.uiUrl, await accessToken(stage, `${stage.name}-editor`));
  await ingestBatch(api, SEED_BATCH);
  await organize(api, refresh);
  console.log(`seed: done. Staff UI ${stage.uiUrl}/  Public API ${stage.publicApi}/search`);
}

/** Downloads the recordings demo/media/sources.json names into .cache/demo-seed/media. */
async function fetchMedia(): Promise<void> {
  for (const [path, source] of Object.entries(loadMediaSources())) {
    await download(source.download, join(CACHE, 'media', path));
    console.log(`media: ${path} (${source.item})`);
  }
}

/**
 * The demo's video and audio (S16c): a 1912 film and a 1912 cylinder recording from the Library
 * of Congress, ingested as one batch (MediaConvert makes the streams; a few minutes), published,
 * and gathered in their own collection.
 */
async function media(stage: Stage): Promise<void> {
  await fetchMedia();
  await wake(stage);
  const api = new Api(stage.uiUrl, await accessToken(stage, `${stage.name}-editor`));
  await ingestBatch(api, MEDIA_BATCH);
  await organize(api, false, false, { works: MEDIA_WORKS, collections: loadCollections('media') });
  console.log(`media: done. Public API ${stage.publicApi}/search?f.collection=roosevelt-1912`);
}

// ---------------------------------------------------------------------------------------------
// video

/** What ffprobe reads from a file: its duration and the codecs of its streams. */
export interface Probe {
  readonly bytes: number;
  readonly seconds: number;
  readonly video: readonly string[];
  readonly audio: readonly string[];
}

function probe(file: string): Probe {
  const out = JSON.parse(
    execFileSync('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'format=duration:stream=codec_type,codec_name',
      '-of',
      'json',
      file,
    ]).toString('utf8'),
  ) as { format?: { duration?: string }; streams?: { codec_type?: string; codec_name?: string }[] };
  const streams = out.streams ?? [];
  const codecs = (type: string) =>
    streams.filter((s) => s.codec_type === type).map((s) => s.codec_name ?? 'unknown');
  return {
    bytes: statSync(file).size,
    seconds: Number(out.format?.duration ?? Number.NaN),
    video: codecs('video'),
    audio: codecs('audio'),
  };
}

/**
 * What is wrong with a film against what it should be: its exact size (or a ceiling), its
 * duration within a second, an H.264 picture and a sound track (Transcribe reads the audio).
 */
export function videoProblems(
  probed: Probe,
  expected: { readonly bytes?: number; readonly maxBytes?: number; readonly seconds: number },
): string[] {
  const problems: string[] = [];
  if (expected.bytes !== undefined && probed.bytes !== expected.bytes)
    problems.push(`${String(probed.bytes)} bytes, not ${String(expected.bytes)}`);
  if (expected.maxBytes !== undefined && probed.bytes >= expected.maxBytes)
    problems.push(`${String(probed.bytes)} bytes, not under ${String(expected.maxBytes)}`);
  if (!(Math.abs(probed.seconds - expected.seconds) <= DURATION_TOLERANCE_SECONDS))
    problems.push(`${String(probed.seconds)} s long, not ${String(expected.seconds)} s`);
  if (probed.video[0] !== 'h264')
    problems.push(`video ${probed.video.join('+') || 'missing'}, not h264`);
  if (probed.audio.length === 0) problems.push('no audio track');
  return problems;
}

async function md5Of(file: string): Promise<string> {
  const hash = createHash('md5');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

/** Where a film's download goes; the file the batch uploads is always `VIDEO_CACHE/<name>`. */
function videoDownload(name: string, source: VideoSource): string {
  return source.accessCopy !== undefined
    ? join(VIDEO_CACHE, 'originals', name)
    : join(VIDEO_CACHE, name);
}

/**
 * The problems of a film's download and, for an access copy, of the copy; `ready` once the file
 * to upload is in place (null: not downloaded).
 */
async function checkVideoFiles(
  name: string,
  source: VideoSource,
): Promise<{ problems: string[]; ready: boolean } | null> {
  const original = videoDownload(name, source);
  if (!existsSync(original)) return null;
  const problems = videoProblems(probe(original), source).map((p) => `${original}: ${p}`);
  if (problems.length === 0 && source.md5 !== undefined) {
    const md5 = await md5Of(original);
    if (md5 !== source.md5) problems.push(`${original}: MD5 ${md5}, not ${source.md5}`);
  }
  if (source.accessCopy !== undefined) {
    const copy = join(VIDEO_CACHE, name);
    if (!existsSync(copy)) return { problems, ready: false };
    problems.push(
      ...videoProblems(probe(copy), {
        maxBytes: source.accessCopy.maxBytes,
        seconds: source.seconds,
      }).map((p) => `${copy}: ${p}`),
    );
  }
  return { problems, ready: true };
}

/**
 * demo/video/ against itself and the real sheet rules: both sheets valid, every film a video work
 * with a source in its batch, the collection and the queries naming only the sheets' works.
 */
export function videoSetProblems(): string[] {
  const problems: string[] = [];
  const sources = loadVideoSources();
  const works = new Set<string>();
  for (const name of Object.keys(VIDEO_BATCHES) as VideoBatch[]) {
    const csv = readFileSync(join(DEMO, 'video', name, 'sheet.csv'), 'utf8');
    for (const row of validateSheet(csv, MEDIA_TYPES)) {
      for (const error of row.errors)
        problems.push(
          `${name} row ${String(row.row)}: ${error.code} ${error.column ?? ''} ${error.message}`,
        );
      const work = row.data.workAccessionNumber ?? '';
      works.add(work);
      if (row.data.work !== undefined && row.data.work.workType !== 'video')
        problems.push(`${name} ${work}: work type ${row.data.work.workType}, not video`);
      if (row.data.work !== undefined && row.data.work.visibility !== 'public')
        problems.push(`${name} ${work}: ${row.data.work.visibility}, not public`);
      if (!VIDEO_WORKS.test(work)) problems.push(`${name}: ${work} is not a VID- accession`);
    }
    for (const file of sheetFiles(csv)) {
      const source = sources[file];
      if (source === undefined) problems.push(`${name}: ${file} has no source`);
      else if (source.batch !== name)
        problems.push(`${file} is in ${name}, its source says ${source.batch}`);
    }
  }
  for (const [file, source] of Object.entries(sources)) {
    if (!works.has(source.work)) problems.push(`source ${file}: ${source.work} is in no sheet`);
    if (source.evidence.length === 0) problems.push(`source ${file}: no rights evidence`);
  }
  for (const collection of loadCollections('video')) {
    for (const work of [...collection.works, collection.representative])
      if (!works.has(work)) problems.push(`collection ${collection.slug}: ${work} is in no sheet`);
  }
  for (const query of loadVideoQueries()) {
    if (!works.has(query.work))
      problems.push(`query "${query.query}": ${query.work} is in no sheet`);
  }
  return problems;
}

/** Hard-links (or copies) a film into demo/video/<batch>/files/, for `batch` or the staff UI. */
function placeVideo(name: string, source: VideoSource): void {
  const target = join(DEMO, 'video', source.batch, 'files', name);
  if (existsSync(target)) return;
  mkdirSync(dirname(target), { recursive: true });
  try {
    linkSync(join(VIDEO_CACHE, name), target);
  } catch {
    copyFileSync(join(VIDEO_CACHE, name), target);
  }
}

/**
 * Downloads the films demo/video/sources.json names into .cache/demo-seed/video, checks each
 * against its recorded size, MD5 and duration, makes the access copies (ffmpeg) and places the
 * files under demo/video/<batch>/files/ (gitignored).
 */
async function fetchVideo(): Promise<void> {
  for (const [name, source] of Object.entries(loadVideoSources())) {
    const original = videoDownload(name, source);
    await download(source.download, original);
    const problems = (await checkVideoFiles(name, source))?.problems ?? [];
    if (problems.length > 0)
      throw new Error(`video: ${problems.join('; ')} (delete it and fetch again)`);
    if (source.accessCopy !== undefined && !existsSync(join(VIDEO_CACHE, name))) {
      const part = join(VIDEO_CACHE, `${name}.part`);
      console.log(`video: ${name}: making the access copy (ffmpeg, several minutes)`);
      execFileSync(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'warning',
          '-stats',
          '-y',
          '-i',
          original,
          ...source.accessCopy.ffmpeg,
          '-f',
          'mp4',
          part,
        ],
        { stdio: 'inherit' },
      );
      const copyProblems = videoProblems(probe(part), {
        maxBytes: source.accessCopy.maxBytes,
        seconds: source.seconds,
      });
      if (copyProblems.length > 0) {
        rmSync(part);
        throw new Error(`video: access copy of ${name}: ${copyProblems.join('; ')}`);
      }
      renameSync(part, join(VIDEO_CACHE, name));
    }
    placeVideo(name, source);
    const size = (statSync(join(VIDEO_CACHE, name)).size / 1e6).toFixed(1);
    console.log(`video: ${name} ${size} MB, checked (${source.item})`);
  }
  console.log(`video: films in ${VIDEO_CACHE}; batch folders demo/video/batch-a, batch-b`);
}

/** `video --dry-run`: the set's own checks, then each fetched film's, without AWS. */
async function videoDryRun(): Promise<void> {
  const problems = videoSetProblems();
  for (const name of Object.keys(VIDEO_BATCHES) as VideoBatch[]) {
    const csv = readFileSync(join(DEMO, 'video', name, 'sheet.csv'), 'utf8');
    console.log(
      `video: ${name}: ${String(sheetFiles(csv).length)} films (${VIDEO_BATCHES[name].key}, transcription ${VIDEO_BATCHES[name].transcribe ? 'on' : 'off'})`,
    );
  }
  for (const [name, source] of Object.entries(loadVideoSources())) {
    const files = await checkVideoFiles(name, source);
    if (files === null) console.log(`video: ${name}: not fetched (npm run demo -- video-fetch)`);
    else if (!files.ready) console.log(`video: ${name}: downloaded, access copy not made yet`);
    else if (files.problems.length === 0) console.log(`video: ${name}: fetched and checked`);
    problems.push(...(files?.problems ?? []));
  }
  console.log(
    `video: ${String(loadVideoQueries().length)} demo queries in demo/video/queries.json`,
  );
  if (problems.length > 0) throw new Error(`video: dry run failed:\n${problems.join('\n')}`);
  console.log('video: dry run passed');
}

/**
 * The films of demo/video/ (transcript search demo): batch A, four narrated films, and batch B,
 * the silent film, each ingested as its own batch (MediaConvert makes the streams), published and
 * gathered in "Moving Images: Demo". Batch A is approved with `processing.transcribe` on, batch B
 * (its film carries a silent audio track) with it off.
 */
async function video(stage: Stage): Promise<void> {
  await fetchVideo();
  await wake(stage);
  const api = new Api(stage.uiUrl, await accessToken(stage, `${stage.name}-editor`));
  for (const [name, spec] of Object.entries(VIDEO_BATCHES)) {
    await ingestBatch(api, {
      key: spec.key,
      label: spec.label,
      sheet: join(DEMO, 'video', name, 'sheet.csv'),
      file: (path) => join(VIDEO_CACHE, path),
      contentType: (path) => MEDIA_TYPES[path.split('.').pop() ?? ''] ?? 'application/octet-stream',
      fetch: 'video-fetch',
      transcribe: spec.transcribe,
    });
  }
  await organize(api, false, false, { works: VIDEO_WORKS, collections: loadCollections('video') });
  console.log(`video: done. Public API ${stage.publicApi}/search?f.collection=moving-images-demo`);
}

/** A collection `batch` gathers the batch's works in (`works` and `representative` optional). */
type BatchCollection = Omit<DemoCollection, 'works' | 'representative'> &
  Partial<Pick<DemoCollection, 'works' | 'representative'>>;

export const BATCH_TYPES: Record<string, string> = {
  ...MEDIA_TYPES,
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  png: 'image/png',
  jp2: 'image/jp2',
  pdf: 'application/pdf',
};

/**
 * Ingests a batch folder (`sheet.csv` and the files it names below `files/`) through the batch
 * API, publishes its public works and, with `collection`, gathers them in that collection in
 * sheet order. Idempotent through `key`, like `seed`.
 */
async function batch(
  stage: Stage,
  user: string,
  options: {
    dir: string;
    key: string;
    label: string;
    collection?: string;
    members?: string;
    transcribe?: boolean;
  },
): Promise<void> {
  const sheetPath = join(options.dir, 'sheet.csv');
  const sheet = readIngestSheet(readFileSync(sheetPath, 'utf8'));
  if (!sheet.ok) throw new Error(JSON.stringify(sheet.issues));
  const works = [
    ...new Set(sheet.rows.map((row) => row.extras['work_accession_number'] ?? '')),
  ].filter((accession) => accession !== '');
  await wake(stage);
  const api = new Api(stage.uiUrl, await accessToken(stage, user));
  const started = Date.now();
  await ingestBatch(api, {
    key: options.key,
    label: options.label,
    sheet: sheetPath,
    file: (path) => join(options.dir, 'files', path),
    contentType: (path) =>
      BATCH_TYPES[path.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream',
    fetch: '(put the files in place)',
    ...(options.transcribe === true ? { transcribe: true } : {}),
  });
  console.log(
    `batch: ${String(works.length)} works ingested in ${String(Math.round((Date.now() - started) / 60_000))} min`,
  );
  const collections: DemoCollection[] = [];
  if (options.collection !== undefined) {
    const spec = JSON.parse(readFileSync(options.collection, 'utf8')) as BatchCollection;
    let members = spec.works ?? works;
    if (options.members !== undefined) {
      // A collection filled by several batches: every member ingested so far, in its order.
      const known = new Set((await api.all<WorkSummary>('/works')).map((w) => w.accessionNumber));
      members = (JSON.parse(readFileSync(options.members, 'utf8')) as string[]).filter((a) =>
        known.has(a),
      );
    }
    collections.push({
      ...spec,
      works: members,
      representative: spec.representative ?? members[0] ?? '',
    });
  }
  const mine = new Set(works);
  await organize(api, false, false, { works: { test: (a) => mine.has(a) }, collections });
  console.log(`batch: done. Staff UI ${stage.uiUrl}/`);
}

// ---------------------------------------------------------------------------------------------
// wake, reset

async function wake(stage: Stage): Promise<void> {
  const started = Date.now();
  for (;;) {
    // A search reads the database (health does not); 503 + Retry-After while Aurora resumes.
    const response = await fetch(`${stage.publicApi}/search?q=wake-${String(Date.now())}`);
    if (response.ok) {
      console.log(
        `wake: database answering after ${String(Math.round((Date.now() - started) / 1000))} s`,
      );
      return;
    }
    console.log(`wake: ${String(response.status)}, retrying`);
    await sleep(5000);
  }
}

/**
 * Puts the stage back to its seeded state after a demo: deletes the works the live batch made,
 * restores each seeded work's record, visibility, publishing and page order from the seed sheet
 * (as new versions, so history keeps the demo's edits), and the collections from their spec.
 */
async function reset(stage: Stage): Promise<void> {
  await wake(stage);
  const api = new Api(stage.uiUrl, await accessToken(stage, `${stage.name}-admin`));
  const summaries = await api.all<WorkSummary>('/works');
  const seeded = seedWorks();
  for (const summary of summaries) {
    const { body: work, etag } = await api.call<Work>('GET', `/works/${summary.id}`);
    if (LIVE_WORKS.includes(work.accessionNumber)) {
      await api.call('DELETE', `/works/${work.id}`, { ifMatch: etag ?? '' });
      console.log(`reset: deleted ${work.accessionNumber} (live batch)`);
      continue;
    }
    const spec = seeded.get(work.accessionNumber);
    if (spec === undefined) continue;
    let version = etag ?? '';
    const published = spec.work.visibility === 'public';
    if (
      canonical(work.mods) !== canonical(spec.work.mods) ||
      work.visibility !== spec.work.visibility ||
      work.published !== published
    ) {
      const patched = await api.call<Work>('PATCH', `/works/${work.id}`, {
        body: { mods: spec.work.mods, visibility: spec.work.visibility, published },
        ifMatch: version,
      });
      version = patched.etag ?? '';
      console.log(`reset: restored ${work.accessionNumber}`);
    }
    const { body: fileSets } = await api.call<{ items: FileSet[] }>(
      'GET',
      `/works/${work.id}/file-sets`,
    );
    const access = fileSets.items.filter((f) => f.role === 'A');
    const ordered = spec.files.flatMap((accession) =>
      access.filter((f) => f.accessionNumber === accession),
    );
    if (ordered.length === access.length && ordered.some((f, i) => f.id !== access[i]?.id)) {
      await api.call('PUT', `/works/${work.id}/file-sets/order`, {
        body: { role: 'A', fileSetIds: ordered.map((f) => f.id) },
        ifMatch: version,
      });
      console.log(`reset: restored the page order of ${work.accessionNumber}`);
    }
  }
  await organize(api, false, true);
  console.log('reset: done');
}

// ---------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      stage: { type: 'string', default: 'demo' },
      user: { type: 'string' },
      reset: { type: 'boolean', default: false },
      refresh: { type: 'boolean', default: false },
      dir: { type: 'string' },
      key: { type: 'string' },
      label: { type: 'string' },
      collection: { type: 'string' },
      members: { type: 'string' },
      transcribe: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
    },
  });
  const [command] = positionals;
  if (command === 'fetch') return fetchImages();
  if (command === 'video-fetch') return fetchVideo();
  if (command === 'video' && values['dry-run']) return videoDryRun();
  if (command === 'ui-batch') {
    uiBatch();
    return;
  }
  execFileSync(join(REPO, 'scripts', 'aws-guard.sh'), ['--stage', values.stage], {
    stdio: 'inherit',
  });
  const stage = await loadStage(values.stage);
  switch (command) {
    case 'users':
      return users(stage, values.reset);
    case 'seed':
      return seed(stage, values.refresh);
    case 'token':
      process.stdout.write(`${await accessToken(stage, values.user ?? `${stage.name}-editor`)}\n`);
      return;
    case 'media':
      return media(stage);
    case 'video':
      return video(stage);
    case 'wake':
      return wake(stage);
    case 'reset':
      return reset(stage);
    case 'batch': {
      const { dir, key, label, collection, members, transcribe } = values;
      if (dir === undefined || key === undefined || label === undefined) {
        throw new Error(
          'usage: npm run demo -- batch --dir <dir> --key <key> --label <label> [--transcribe]',
        );
      }
      return batch(stage, values.user ?? `${stage.name}-editor`, {
        dir,
        key,
        label,
        ...(collection !== undefined ? { collection } : {}),
        ...(members !== undefined ? { members } : {}),
        ...(transcribe ? { transcribe } : {}),
      });
    }
    default:
      throw new Error(
        'usage: npm run demo -- <users|fetch|seed|media|video-fetch|video|token|wake|reset|ui-batch|batch> [--stage demo|share]',
      );
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
