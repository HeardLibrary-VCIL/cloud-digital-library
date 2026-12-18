/**
 * LUNA exports -> CDL ingest batches (packages/importers/README.md).
 *
 *   npm run luna -w @cdl/importers -- convert <export.csv> --out <dir> [--schema vra|pbcore|mods] [--prefix P]
 *       records.json, mods.xml (MODS 3.8, XSD-checked), report.md / report.json, sheet.csv
 *   npm run luna -w @cdl/importers -- fetch <dir> --collection <LUNA collection id> [--sample N | --only A,B] [--max-bytes B]
 *       downloads each record's media from the LUNA instance (--luna, default CU's) into <dir>/files
 *   npm run luna -w @cdl/importers -- sheet <dir> [--visibility public|institution|private] [--chunk 1-100]
 *       <dir>/batch/sheet.csv for the records whose media was fetched, files in <dir>/batch/files
 *
 * Directories hold catalog data and media: keep them out of the repository (.cache/ is ignored).
 */
import type { WorkType } from '@cdl/db';
import {
  parseMods,
  recordToRow,
  rowToRecord,
  toModsCollectionXml,
  toModsXml,
  type ModsRecord,
} from '@cdl/domain';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  accessionOf,
  convertLunaExport,
  detectSchema,
  ingestSheet,
  leadingPadding,
  modsXsdErrors,
  readLunaExport,
  reportMarkdown,
  SCHEMAS,
  VISIBILITIES,
  type SheetFile,
  type SheetWork,
  type Visibility,
} from '../src/index.js';

const USER_AGENT = 'cdl-luna-import/1.0 (Cloud Digital Library; sample data, read-only)';
const DEFAULT_LUNA = 'https://cudl.colorado.edu';
/** Until the response headers arrive. */
const REQUEST_TIMEOUT_MS = 60_000;
/** A download with no bytes for this long is aborted. */
const STALL_MS = 120_000;

interface StoredRecord {
  readonly accession: string;
  readonly row: number;
  readonly media: string;
  readonly recordId: string | undefined;
  readonly label: string | undefined;
  readonly workType: WorkType;
  readonly record: ModsRecord;
}

/** What `fetch` got for a record: its files (below <dir>/files) and how they are shown. */
interface Fetched {
  readonly files: readonly SheetFile[];
  readonly workType: WorkType;
  readonly behavior?: 'paged';
  readonly bytes: number;
  /** What was changed in the downloaded file, if anything. */
  readonly repaired?: string;
}

/** Drops leading NUL padding before an MPEG frame (see leadingPadding); the bytes removed. */
async function stripPadding(path: string): Promise<number> {
  const handle = await open(path, 'r');
  const head = new Uint8Array(65_536);
  const { bytesRead } = await handle.read(head, 0, head.length, 0);
  await handle.close();
  const padding = leadingPadding(head.subarray(0, bytesRead));
  if (padding === 0) return 0;
  await pipeline(createReadStream(path, { start: padding }), createWriteStream(`${path}.part`));
  renameSync(`${path}.part`, path);
  return padding;
}

// T is the caller's claim about the file it wrote earlier (a cast).
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;
const writeJson = (path: string, value: unknown) => {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function convert(input: string, out: string, schemaId: string | undefined, prefix: string) {
  const data = readLunaExport(readFileSync(input, 'utf8'));
  const schema =
    schemaId !== undefined ? SCHEMAS.find((s) => s.id === schemaId) : detectSchema(data.headers);
  if (schema === undefined) {
    throw new Error(
      schemaId !== undefined
        ? `unknown schema ${schemaId}; one of ${SCHEMAS.map((s) => s.id).join(', ')}`
        : 'no known LUNA schema matches these columns; pass --schema',
    );
  }
  const { records, report } = convertLunaExport(data, schema);
  const xmls = records.map((r) => toModsXml(r.record));
  const xsdErrors = await modsXsdErrors(xmls);
  // MODS XML and the sheet's columns must give the same record back.
  const same = (a: unknown, b: ModsRecord) => JSON.stringify(a) === JSON.stringify(b);
  const roundTripErrors = records.flatMap((r, i) => {
    const mods = parseMods(xmls[i] ?? '');
    const row = rowToRecord(recordToRow(r.record));
    return [
      ...(mods.ok && same(mods.record, r.record)
        ? []
        : [`row ${r.row}: MODS XML round trip differs`]),
      ...(row.ok && same(row.record, r.record) ? [] : [`row ${r.row}: CSV round trip differs`]),
    ];
  });
  mkdirSync(out, { recursive: true });
  const stored: StoredRecord[] = records.map((r) => ({
    accession: accessionOf(r.media, prefix),
    row: r.row,
    media: r.media,
    recordId: r.recordId,
    label: r.label,
    workType: schema.workType,
    record: r.record,
  }));
  const duplicate = stored.find(
    (r, i) => stored.findIndex((s) => s.accession === r.accession) !== i,
  );
  if (duplicate !== undefined)
    throw new Error(`two records have the accession ${duplicate.accession}`);
  writeJson(join(out, 'records.json'), stored);
  writeFileSync(join(out, 'mods.xml'), toModsCollectionXml(stored.map((r) => r.record)));
  writeJson(join(out, 'report.json'), { ...report, xsdErrors, roundTripErrors });
  writeFileSync(
    join(out, 'report.md'),
    reportMarkdown(`${basename(input)} (${schema.title})`, report, xsdErrors),
  );
  writeFileSync(
    join(out, 'sheet.csv'),
    ingestSheet(
      stored.map((r) => ({
        accession: r.accession,
        record: r.record,
        workType: r.workType,
        files: [{ filename: r.media, ...(r.label !== undefined ? { label: r.label } : {}) }],
      })),
      'private',
    ),
  );
  const unmapped = report.unmapped.filter((c) => c.filled > 0);
  console.log(
    `convert: ${schema.id}: ${report.rows} rows, ${report.converted} records, ${report.failed.length} failed, ` +
      `${unmapped.length} unmapped columns with values, ${report.warnings.reduce((n, w) => n + w.count, 0)} value warnings, ` +
      `XSD ${xsdErrors.length === 0 ? 'valid' : `${xsdErrors.length} errors`}, ` +
      `round trips ${roundTripErrors.length === 0 ? 'identical' : `${roundTripErrors.length} differ`} -> ${out}`,
  );
  if (xsdErrors.length + roundTripErrors.length + report.failed.length > 0) process.exitCode = 1;
}

// ---------------------------------------------------------------------------------------------
// fetch: LUNA's public search API lists a collection's items with their media URLs; images come
// from its IIIF Image API at full size, a book's pages from its IIIF manifest.

interface LunaItem {
  readonly id: string;
  readonly mediaType: string;
  readonly urlSize2?: string;
  readonly iiifManifest?: string;
}

class Luna {
  private last = 0;
  constructor(
    readonly base: string,
    private readonly delayMs: number,
  ) {}

  /** Requests at most one per `delayMs` (LUNA's robots.txt asks for a 10 s crawl delay). */
  async get(url: string, init: RequestInit = {}): Promise<Response> {
    const wait = this.last + this.delayMs - Date.now();
    if (wait > 0) await sleep(wait);
    for (let attempt = 1; ; attempt += 1) {
      this.last = Date.now();
      try {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          ...init,
          headers: { 'user-agent': USER_AGENT, ...(init.headers as Record<string, string>) },
        });
        if (response.ok) return response;
        if (attempt >= 3 || response.status < 500) throw new Error(`${response.status} for ${url}`);
      } catch (error) {
        if (attempt >= 3) throw error;
      }
      await sleep(this.delayMs * attempt);
    }
  }

  async json<T>(url: string): Promise<T> {
    return (await (await this.get(url)).json()) as T;
  }

  async items(collection: string): Promise<LunaItem[]> {
    const items: LunaItem[] = [];
    for (let offset = 0; ;) {
      const page = await this.json<{ totalResults: string; results?: LunaItem[] }>(
        `${this.base}/luna/servlet/as/search?lc=${encodeURIComponent(collection)}&bs=100&os=${offset}`,
      );
      const results = page.results ?? [];
      items.push(...results);
      offset += results.length;
      if (results.length === 0 || offset >= Number(page.totalResults)) return items;
    }
  }

  /** Size in bytes from a one-byte range request. */
  async size(url: string): Promise<number> {
    const response = await this.get(url, { headers: { range: 'bytes=0-0' } });
    await response.body?.cancel();
    const range = /\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
    return Number(range?.[1] ?? response.headers.get('content-length') ?? -1);
  }

  async download(url: string, target: string): Promise<number> {
    if (existsSync(target) && statSync(target).size > 0) return statSync(target).size;
    for (let attempt = 1; ; attempt += 1) {
      // A transfer that stalls (no bytes for STALL_MS) is aborted and tried again.
      const stalled = new AbortController();
      const response = await this.get(url, { signal: stalled.signal });
      if (response.body === null) throw new Error(`no body for ${url}`);
      let last = Date.now();
      const watch = setInterval(() => {
        if (Date.now() - last > STALL_MS) stalled.abort(new Error(`stalled: ${url}`));
      }, 5_000);
      try {
        await pipeline(
          Readable.fromWeb(response.body as never),
          async function* (chunks: AsyncIterable<Buffer>) {
            for await (const chunk of chunks) {
              last = Date.now();
              yield chunk;
            }
          },
          createWriteStream(`${target}.part`),
        );
        renameSync(`${target}.part`, target);
        return statSync(target).size;
      } catch (error) {
        if (attempt >= 3) throw error;
        console.log(`fetch: retrying ${url} (${String(error)})`);
      } finally {
        clearInterval(watch);
      }
    }
  }
}

/**
 * The IIIF Image API JPEG of an image service at its full width (`full/full` is capped at the
 * tile size, 1536 px, by LUNA).
 */
async function fullJpeg(luna: Luna, service: string, width?: number): Promise<string> {
  const base = service.replace(/\/$/, '');
  const w = width ?? (await luna.json<{ width: number }>(`${base}/info.json`)).width;
  return `${base}/full/${w},/0/default.jpg`;
}

interface Manifest {
  sequences?: {
    canvases?: {
      label?: string;
      width?: number;
      images?: { resource?: { service?: { '@id'?: string } } }[];
    }[];
  }[];
}

/** Evenly spread `count` of `items` (all when count is undefined or larger). */
function spread<T>(items: readonly T[], count: number | undefined): T[] {
  if (count === undefined || count >= items.length) return [...items];
  return Array.from(
    { length: count },
    (_, i) => items[Math.floor((i * items.length) / count)],
  ).filter((item): item is T => item !== undefined);
}

async function fetchMedia(
  dir: string,
  collection: string,
  options: {
    luna: string;
    sample?: number;
    only?: readonly string[];
    maxBytes?: number;
    delayMs: number;
  },
) {
  const records = readJson<StoredRecord[]>(join(dir, 'records.json'));
  const luna = new Luna(options.luna, options.delayMs);
  const itemsFile = join(dir, 'luna-items.json');
  if (!existsSync(itemsFile)) writeJson(itemsFile, await luna.items(collection));
  const items = readJson<LunaItem[]>(itemsFile);
  // A LUNA item id is <institution>~<collection>~<collection>~<record id>~<media id>.
  const byRecord = new Map(items.map((item) => [item.id.split('~')[3] ?? '', item]));
  const fetchedFile = join(dir, 'fetched.json');
  const fetched: Record<string, Fetched> = existsSync(fetchedFile) ? readJson(fetchedFile) : {};
  const skipped: Record<string, string> = {};
  const files = join(dir, 'files');
  mkdirSync(files, { recursive: true });
  const started = Date.now();
  let bytes = 0;
  const only = options.only;
  const wanted =
    only !== undefined
      ? records.filter((r) => only.includes(r.accession))
      : spread(records, options.sample);
  for (const [index, record] of wanted.entries()) {
    if (fetched[record.accession] !== undefined) continue;
    const item = byRecord.get(record.recordId ?? '');
    if (item === undefined) {
      skipped[record.accession] = `LUNA has no item for record ${record.recordId ?? '(none)'}`;
      continue;
    }
    const progress = `fetch: ${index + 1}/${wanted.length} ${record.accession}`;
    if (item.mediaType === 'Image' && item.iiifManifest !== undefined) {
      const service = item.iiifManifest.replace('/iiif/m/', '/iiif/').replace(/\/manifest$/, '');
      const filename = `${record.accession}.jpg`;
      const size = await luna.download(await fullJpeg(luna, service), join(files, filename));
      fetched[record.accession] = {
        files: [{ filename, ...(record.label !== undefined ? { label: record.label } : {}) }],
        workType: 'image',
        bytes: size,
      };
      bytes += size;
    } else if (item.mediaType === 'Book' && item.iiifManifest !== undefined) {
      const manifest = await luna.json<Manifest>(item.iiifManifest);
      const canvases = manifest.sequences?.[0]?.canvases ?? [];
      const pages: SheetFile[] = [];
      let size = 0;
      mkdirSync(join(files, record.accession), { recursive: true });
      for (const [page, canvas] of canvases.entries()) {
        const service = canvas.images?.[0]?.resource?.service?.['@id'];
        if (service === undefined) continue;
        const filename = `${record.accession}/${String(page + 1).padStart(4, '0')}.jpg`;
        size += await luna.download(
          await fullJpeg(luna, service, canvas.width),
          join(files, filename),
        );
        pages.push({ filename, label: canvas.label ?? `Page ${page + 1}` });
      }
      fetched[record.accession] = {
        files: pages,
        workType: 'image',
        behavior: 'paged',
        bytes: size,
      };
      bytes += size;
    } else if (item.urlSize2 !== undefined && ['AUDIO', 'VIDEO'].includes(item.mediaType)) {
      const size = await luna.size(item.urlSize2);
      if (options.maxBytes !== undefined && size > options.maxBytes) {
        skipped[record.accession] = `media is ${size} bytes, over --max-bytes ${options.maxBytes}`;
        console.log(`${progress}: skipped, ${(size / 1e9).toFixed(2)} GB`);
        continue;
      }
      const filename = basename(record.media);
      const target = join(files, filename);
      await luna.download(item.urlSize2, target);
      const padding = await stripPadding(target);
      const got = statSync(target).size;
      fetched[record.accession] = {
        files: [{ filename }],
        workType: item.mediaType === 'AUDIO' ? 'audio' : 'video',
        bytes: got,
        ...(padding > 0
          ? { repaired: `removed ${padding} leading NUL bytes before the first frame` }
          : {}),
      };
      bytes += got;
    } else {
      skipped[record.accession] = `LUNA media type ${item.mediaType} has no media URL`;
      continue;
    }
    writeJson(fetchedFile, fetched);
    console.log(`${progress}: ${((fetched[record.accession]?.bytes ?? 0) / 1e6).toFixed(1)} MB`);
  }
  writeJson(fetchedFile, fetched);
  writeJson(join(dir, 'fetch-skipped.json'), skipped);
  const minutes = (Date.now() - started) / 60_000;
  console.log(
    `fetch: ${Object.keys(fetched).length} records fetched (${(bytes / 1e9).toFixed(2)} GB this run, ` +
      `${minutes.toFixed(1)} min), ${Object.keys(skipped).length} skipped (fetch-skipped.json)`,
  );
}

/**
 * <dir>/batch (or <dir>/batch-<from>-<to> for a chunk): the sheet of the fetched records (the
 * `from`-th to `to`-th, 1-based, in export order) and their files (hard links).
 */
function sheet(dir: string, visibility: Visibility, chunk?: { from: number; to: number }) {
  const records = readJson<StoredRecord[]>(join(dir, 'records.json'));
  const fetched = readJson<Record<string, Fetched>>(join(dir, 'fetched.json'));
  const available = records.filter((record) => fetched[record.accession] !== undefined);
  const chosen = chunk !== undefined ? available.slice(chunk.from - 1, chunk.to) : available;
  const batch = join(dir, chunk !== undefined ? `batch-${chunk.from}-${chunk.to}` : 'batch');
  rmSync(batch, { recursive: true, force: true });
  const works: SheetWork[] = [];
  for (const record of chosen) {
    const got = fetched[record.accession];
    if (got === undefined) continue;
    for (const file of got.files) {
      const target = join(batch, 'files', file.filename);
      mkdirSync(join(target, '..'), { recursive: true });
      linkSync(join(dir, 'files', file.filename), target);
    }
    works.push({
      accession: record.accession,
      record: record.record,
      workType: got.workType,
      ...(got.behavior !== undefined ? { behavior: got.behavior } : {}),
      files: got.files,
    });
  }
  mkdirSync(batch, { recursive: true });
  writeFileSync(join(batch, 'sheet.csv'), ingestSheet(works, visibility));
  // Every fetched record in export order: the collection's members across all chunks.
  writeJson(
    join(dir, 'members.json'),
    available.map((record) => record.accession),
  );
  const fileCount = works.reduce((n, w) => n + w.files.length, 0);
  console.log(
    `sheet: ${works.length} works, ${fileCount} files, visibility ${visibility} -> ${batch}`,
  );
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      schema: { type: 'string' },
      prefix: { type: 'string', default: '' },
      collection: { type: 'string' },
      luna: { type: 'string', default: DEFAULT_LUNA },
      sample: { type: 'string' },
      only: { type: 'string' },
      'max-bytes': { type: 'string' },
      delay: { type: 'string', default: '10' },
      visibility: { type: 'string', default: 'private' },
      chunk: { type: 'string' },
    },
  });
  const [command, path] = positionals;
  if (command === 'convert' && path !== undefined && values.out !== undefined) {
    return convert(path, values.out, values.schema, values.prefix);
  }
  if (command === 'fetch' && path !== undefined && values.collection !== undefined) {
    return fetchMedia(path, values.collection, {
      luna: values.luna,
      delayMs: Number(values.delay) * 1000,
      ...(values.sample !== undefined ? { sample: Number(values.sample) } : {}),
      ...(values.only !== undefined ? { only: values.only.split(',') } : {}),
      ...(values['max-bytes'] !== undefined ? { maxBytes: Number(values['max-bytes']) } : {}),
    });
  }
  if (command === 'sheet' && path !== undefined) {
    const visibility = VISIBILITIES.find((v) => v === values.visibility);
    if (visibility === undefined)
      throw new Error(`--visibility is one of ${VISIBILITIES.join(', ')}`);
    const range = values.chunk !== undefined ? /^(\d+)-(\d+)$/.exec(values.chunk) : null;
    if (values.chunk !== undefined && range === null) throw new Error('--chunk is <from>-<to>');
    sheet(
      path,
      visibility,
      range !== null ? { from: Number(range[1]), to: Number(range[2]) } : undefined,
    );
    return;
  }
  throw new Error(
    'usage: luna convert <export.csv> --out <dir> | fetch <dir> --collection <id> | sheet <dir> --visibility <v>',
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
