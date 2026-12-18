/**
 * The search relevance kit against a deployed stage (S0; tests/relevance/kit.ts): CU's searches,
 * run through the stage's Public API as the public site runs them (a first page of 24 with
 * facets, then later pages), measured as the PGlite kit measures them, beside the numbers of the
 * internal search-quality report. Read-only: it only sends GET requests to the anonymous Public API (the
 * stage's URL comes from CloudFormation DescribeStacks after scripts/aws-guard.sh), like any
 * visitor. A search that embeds its query costs a Nova call (well under a cent for the kit), and
 * the first request wakes a paused Aurora.
 *
 *   npm run search:relevance -- --stage demo
 *   npm run search:relevance -- --api https://<public-api>/api/v1 [--json] [--max <hits>]
 *
 * Relevance is judged on the first 24 hits only (each one's record read with GET /works/{id});
 * `keyword` and `other` count up to `--max` hits (default 600) and say so when cut. Then what
 * typing the kit's searches suggests (GET /suggest, S4), beside what the fixture suggests, and
 * the facet checks (S3, `FACET_CHECKS`): where a value sits in a facet of a search, in the panel
 * or in the "more" dialog. A stage before S4 or S3 answers 404 to either, printed as not served.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isValidStageName } from '../infra/lib/stages.js';
import {
  FACET_CHECKS,
  FACET_SHOWN,
  facetCheckPath,
  KIT,
  measure,
  measureFacet,
  REPORT,
  SUGGESTIONS,
  type FacetCheck,
  type FacetMeasure,
  type KitHit,
  type KitQuery,
  type Measures,
} from '../tests/relevance/kit.js';
import { stackOutputs } from './lib/stack-outputs.js';

/** The public site's first page (SearchScreen: PAGE_SIZE, FACET_LIMIT). */
export const FIRST_PAGE = 24;
export const FACET_LIMIT = 30;
const LATER_PAGE = 100;
/** Records read at once with GET /works/{id}. */
const CONCURRENCY = 4;

export type Fetch = (
  url: string,
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

interface SearchPage {
  readonly total: number;
  readonly items: (KitHit & {
    readonly id: string;
    readonly match:
      (KitHit['match'] & { readonly images?: { readonly similarity: number }[] }) | null;
  })[];
  readonly nextCursor: string | null;
}

/** The path of a kit search's page: the first as the site asks for it, later ones by cursor. */
export function searchPath(query: KitQuery, cursor?: string): string {
  const params = new URLSearchParams({ q: query.q });
  if (query.subject !== undefined) params.set('f.subject', query.subject);
  if (cursor === undefined) {
    params.set('limit', String(FIRST_PAGE));
    params.set('facetLimit', String(FACET_LIMIT));
  } else {
    params.set('limit', String(LATER_PAGE));
    params.set('facets', 'false');
    params.set('cursor', cursor);
  }
  return `/search?${params.toString()}`;
}

/** `GET /suggest` for what is typed, as the public site's search box asks for it. */
export function suggestPath(typed: string): string {
  return `/suggest?${new URLSearchParams({ q: typed }).toString()}`;
}

/**
 * What typing `typed` suggests on a stage, as `kind: label`, best first; null when the stage does
 * not serve suggestions (before S4).
 */
export async function suggestOnStage(
  fetcher: Fetch,
  api: string,
  typed: string,
): Promise<string[] | null> {
  try {
    const body = await getJson<{ items: { kind: string; label: string }[] }>(
      fetcher,
      `${api}${suggestPath(typed)}`,
    );
    return body.items.map((s) => `${s.kind}: ${s.label}`);
  } catch (error) {
    if (error instanceof Error && error.message.endsWith(' 404')) return null;
    throw error;
  }
}

/** Answers while Aurora resumes from auto-pause (or the API is briefly busy) are retried. */
const RETRY_STATUSES = new Set([429, 502, 503, 504]);
const RETRIES = 8;
const RETRY_DELAY_MS = 5000;

async function getJson<T>(fetcher: Fetch, url: string): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetcher(url);
    if (response.ok) return (await response.json()) as T;
    if (!RETRY_STATUSES.has(response.status) || attempt >= RETRIES) {
      throw new Error(`GET ${url}: ${String(response.status)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
  }
}

export interface StageMeasures extends Measures {
  /** Hits were cut at `--max`: `keyword` and `other` count only those read. */
  readonly cut: boolean;
  /** Lowest and highest image similarity of the image-only hits read. */
  readonly imageOnlySimilarity: readonly [number, number] | null;
}

/** One kit search on a stage, measured. */
export async function measureOnStage(
  fetcher: Fetch,
  api: string,
  query: KitQuery,
  max: number,
  records: Map<string, Promise<string>>,
): Promise<StageMeasures> {
  const first = await getJson<SearchPage>(fetcher, `${api}${searchPath(query)}`);
  const items = [...first.items];
  let cursor = first.nextCursor;
  while (cursor !== null && items.length < max) {
    const next = await getJson<SearchPage>(fetcher, `${api}${searchPath(query, cursor)}`);
    items.push(...next.items);
    cursor = next.nextCursor;
  }
  const hits = items.slice(0, max);
  const top = hits.slice(0, FIRST_PAGE);
  const judged = new Map<string, boolean>();
  if (query.relevant !== undefined) {
    const judge = query.relevant;
    for (let i = 0; i < top.length; i += CONCURRENCY) {
      await Promise.all(
        top.slice(i, i + CONCURRENCY).map(async (hit) => {
          let text = records.get(hit.id);
          if (text === undefined) {
            text = getJson<{ mods: unknown }>(fetcher, `${api}/works/${hit.id}`).then((work) =>
              JSON.stringify(work.mods),
            );
            records.set(hit.id, text);
          }
          judged.set(hit.id, judge.test(await text));
        }),
      );
    }
  }
  const byId = new Map(hits.map((hit) => [hit.accessionNumber, hit.id]));
  const measures = measure(
    query,
    first.total,
    hits,
    (hit) => {
      const id = byId.get(hit.accessionNumber);
      return id !== undefined && judged.get(id) === true;
    },
    false,
  );
  const similarities = hits
    .filter((hit) => hit.match !== null && hit.match.keyword === null)
    .flatMap((hit) => hit.match?.images?.slice(0, 1).map((image) => image.similarity) ?? []);
  return {
    ...measures,
    cut: cursor !== null || items.length > max,
    imageOnlySimilarity:
      similarities.length > 0 ? [Math.min(...similarities), Math.max(...similarities)] : null,
  };
}

/** One facet check on a stage; null when the stage does not serve it (before S3). */
export async function measureFacetOnStage(
  fetcher: Fetch,
  api: string,
  check: FacetCheck,
): Promise<FacetMeasure | null> {
  try {
    return measureFacet(
      check,
      await getJson<Parameters<typeof measureFacet>[1]>(fetcher, `${api}${facetCheckPath(check)}`),
    );
  } catch (error) {
    if (error instanceof Error && error.message.endsWith(' 404')) return null;
    throw error;
  }
}

/** One line per facet check. */
export function formatFacetRow(check: FacetCheck, m: FacetMeasure | null): string {
  const where = check.more !== undefined ? `dialog "${check.more}"` : 'panel';
  const found =
    m === null
      ? 'not served (no S3 here)'
      : m.position === null
        ? `not listed (total ${String(m.total)})`
        : `#${String(m.position)}${check.more === undefined && m.position > FACET_SHOWN ? ' (behind more)' : ''}, ${String(m.count)} works (total ${String(m.total)})`;
  return `${check.id}  ${check.facet} ${check.value} in ${where}: ${found}`;
}

/** One line per search: what it measured, and the report's demo numbers. */
export function formatRow(query: KitQuery, m: StageMeasures): string {
  const relevant =
    m.relevantAt10 !== undefined ? ` · ${String(m.relevantAt10)} · ${String(m.relevantAt24)}` : '';
  const ranks =
    m.ranks !== undefined
      ? `; ranks ${m.ranks.map((r) => (r === null ? '—' : `#${String(r)}`)).join(', ')}`
      : '';
  const similarity =
    m.imageOnlySimilarity !== null
      ? `; image-only similarity ${m.imageOnlySimilarity.map((s) => s.toFixed(3)).join('-')}`
      : '';
  const report = REPORT[query.id];
  return [
    `${query.id}  ${query.q}${query.subject !== undefined ? ` + subject ${query.subject}` : ''}`,
    `  now:       ${String(m.total)}${relevant} (${String(m.keyword)} keyword, ${String(m.other)} other${m.cut ? ', cut' : ''}; ${String(m.otherAt24)} other in the first 24${ranks}${similarity})`,
    ...(report !== undefined
      ? [`  report:    today ${report.today}; prototype ${report.prototype}`]
      : []),
  ].join('\n');
}

async function apiOf(values: {
  stage?: string | undefined;
  api?: string | undefined;
}): Promise<string> {
  if (values.api !== undefined) return values.api.replace(/\/+$/, '');
  const stage = values.stage;
  if (stage === undefined || !isValidStageName(stage)) {
    throw new Error(
      'usage: npm run search:relevance -- --stage <dev-name|test|demo|share> | --api <url> [--json] [--max <hits>]',
    );
  }
  execFileSync(join(import.meta.dirname, 'aws-guard.sh'), ['--stage', stage], {
    stdio: ['ignore', 2, 'inherit'],
  });
  const url = (await stackOutputs(stage, 'Edge'))?.['PublicApiBaseUrl'];
  if (url === undefined || url === '') throw new Error(`the ${stage} stage has no Public API`);
  return url.replace(/\/+$/, '');
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      stage: { type: 'string' },
      api: { type: 'string' },
      json: { type: 'boolean', default: false },
      max: { type: 'string', default: '600' },
    },
  });
  const api = await apiOf(values);
  const max = Number(values.max);
  if (!Number.isInteger(max) || max < FIRST_PAGE)
    throw new Error(`--max must be ${String(FIRST_PAGE)} or more`);
  const fetcher: Fetch = (url) => fetch(url, { headers: { accept: 'application/json' } });
  const records = new Map<string, Promise<string>>();
  const results: Record<string, StageMeasures> = {};
  for (const query of KIT.filter((q) => q.row !== undefined)) {
    const m = await measureOnStage(fetcher, api, query, max, records);
    results[query.id] = m;
    if (!values.json) process.stdout.write(`${formatRow(query, m)}\n`);
  }
  const suggested: Record<string, string[] | null> = {};
  for (const check of SUGGESTIONS) {
    const items = await suggestOnStage(fetcher, api, check.typed);
    suggested[check.typed] = items;
    if (!values.json) {
      const shown = items === null ? 'not served (no S4 here)' : items.join('; ') || '(none)';
      const fixture = check.first.length > 0 ? check.first.join('; ') : '(none)';
      process.stdout.write(`suggest ${check.typed}: ${shown} · fixture ${fixture}\n`);
    }
  }
  const facets: Record<string, FacetMeasure | null> = {};
  for (const check of FACET_CHECKS) {
    const m = await measureFacetOnStage(fetcher, api, check);
    facets[check.id] = m;
    if (!values.json) process.stdout.write(`${formatFacetRow(check, m)}\n`);
  }
  if (values.json)
    process.stdout.write(
      `${JSON.stringify({ ...results, suggestions: suggested, facets }, null, 2)}\n`,
    );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
