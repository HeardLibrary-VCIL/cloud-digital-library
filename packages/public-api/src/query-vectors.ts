import type { Logger } from '@aws-lambda-powertools/logger';
import {
  embeddingTextOf,
  isImageSearchModel,
  isTranscriptSearchModel,
  parseQuery,
  type ImageSearchModel,
  type TranscriptSearchModel,
} from '@cdl/db';
import type { QueryEmbedder } from '@cdl/events/nova';

/**
 * Query vectors for search with image results (S14b, ADR 0041) and transcript results (the
 * video demo plan §2.4): one Nova MME `IMAGE_RETRIEVAL` vector at the image rows' size and,
 * requested in parallel, one `TEXT_RETRIEVAL` vector at 1,024-d for the transcript rows. Both
 * share the cache, the rate and the breaker below. The Public API is anonymous, so
 * every search that reaches Bedrock costs money and model quota; these limits keep that bounded
 * per execution environment, and a search never waits long or fails because of it:
 *
 * - **Text:** the words and phrases the query asks for (`embeddingTextOf`, from the same parse
 *   as the keyword lists): nothing excluded (`-word`, `NOT "a phrase"`; the search still leaves
 *   out image matches whose record has an excluded word), no operators or quotes, lowercased,
 *   spaces collapsed, cut to 200 characters; with fewer than two letters or digits there is no
 *   vector (`off`).
 * - **Cache:** the last 1,000 vectors (least recently used out first); identical queries in
 *   flight share one call.
 * - **Rate:** a token bucket of 5 Bedrock calls a second, bursts of 20; a search takes a token
 *   per vector it does not have yet, all or none; past it the search is keyword only
 *   (`unavailable`).
 * - **Time:** 1.5 s per call, then keyword only; a cursor of a search with image matches waits up
 *   to 5 s, because its page needs the same vector.
 * - **Breaker:** after 3 failures in a row, no calls for 30 s.
 *
 * In front of all of this are the HTTP API's throttle (50 requests a second, bursts of 100) and
 * CloudFront's 60 s cache of search responses; IAM allows the function this one model only.
 */

/**
 * The cosine similarity an image needs to match a query, per model, set on demo's 563 public
 * images with 18 queries that have known answers and 14 that have none (ADR 0041), leaning to
 * more results rather than none (project lead, 2026-10-28):
 * - `nova-mme-3072`, 0.21: keeps all 18 answers, among them girl (the Oz book), rabbit, rats,
 *   mouse, rat (0.216) and a busy city street (0.227); 9 of the 14 nonsense queries then return
 *   28 works in all, mostly blank album pages. Lower floors add no answers, only nonsense
 *   (0.20: 35 works); 0.23 keeps 16 answers with 15 nonsense works.
 * - `nova-mme-1024`, 0.24: keeps 16 of 18 answers; 7 nonsense queries return 17 works.
 * Set them again from the relevance kit (S14-eval).
 */
export const IMAGE_MATCH_FLOORS: Readonly<Record<ImageSearchModel, number>> = {
  'nova-mme-1024': 0.24,
  'nova-mme-3072': 0.21,
};

/**
 * The cosine similarity a transcript window needs to match a query (`TEXT_RETRIEVAL` against
 * `GENERIC_INDEX` windows), per model, set on share's four narrated demo films (49 windows) with
 * the 16 demo queries that have answers in them and 20 that have none (ADR 0050):
 * - `nova-mme-1024`, 0.50: every answer the words alone miss scores 0.577-0.745 (the
 *   paraphrases); 2 of the 20 return 3 works ("stock market crash" 0.527, "Theodore Roosevelt
 *   speech" 0.544 to About Faces). Any English query scores 0.40-0.47 against narration, so the
 *   first setting, 0.35, matched 17 of the 20 (61 works) and gave every demo query all four
 *   films; 0.55 drops every one of the 20 but keeps only 0.03 under the weakest paraphrase.
 * Set it again from the relevance kit, and on demo once its 54.8 hours are transcribed.
 */
export const TRANSCRIPT_MATCH_FLOORS: Readonly<Record<TranscriptSearchModel, number>> = {
  'nova-mme-1024': 0.5,
};

export interface QueryVectorLimits {
  readonly maxChars: number;
  readonly minAlphanumerics: number;
  readonly cacheSize: number;
  readonly callsPerSecond: number;
  readonly burst: number;
  readonly timeoutMs: number;
  readonly patientTimeoutMs: number;
  readonly breakerFailures: number;
  readonly breakerCoolDownMs: number;
}

export const QUERY_VECTOR_LIMITS: QueryVectorLimits = {
  maxChars: 200,
  minAlphanumerics: 2,
  cacheSize: 1000,
  callsPerSecond: 5,
  burst: 20,
  timeoutMs: 1500,
  patientTimeoutMs: 5000,
  breakerFailures: 3,
  breakerCoolDownMs: 30_000,
};

export type UnavailableReason = 'rate-limited' | 'circuit-open' | 'timeout' | 'error';

export type QueryVector<Model extends string = ImageSearchModel> =
  | {
      readonly status: 'on';
      /** The rows the vector is for. */
      readonly model: Model;
      readonly vector: readonly number[];
      readonly cached: boolean;
    }
  /** Nothing to embed (no words left), or this matching is switched off. */
  | { readonly status: 'off' }
  | { readonly status: 'unavailable'; readonly reason: UnavailableReason };

/** A query's vector for the transcript rows. */
export type TranscriptVector = QueryVector<TranscriptSearchModel>;

/** A query's vectors: for the image rows, and for the transcript rows. */
export interface SearchVectors {
  readonly image: QueryVector;
  /** `off` when transcript matching is switched off (no transcript embedder). */
  readonly transcript: TranscriptVector;
}

export interface QueryVectors {
  /**
   * Both vectors of a query, requested in parallel. `patient`: for a cursor's page, which must
   * match again (longer timeout).
   */
  vectorsFor(q: string, options?: { readonly patient?: boolean }): Promise<SearchVectors>;
}

/** The query text that is embedded, or undefined when nothing worth embedding is left. */
export function embeddingText(
  q: string,
  limits: Pick<QueryVectorLimits, 'maxChars' | 'minAlphanumerics'> = QUERY_VECTOR_LIMITS,
): string | undefined {
  return embeddingTextOf(parseQuery(q), limits);
}

export interface QueryVectorOptions {
  /** Embeds a query for the image rows (`IMAGE_RETRIEVAL`). */
  readonly embedder: QueryEmbedder;
  /** Embeds a query for the transcript rows (`TEXT_RETRIEVAL`); without it, no transcript vector. */
  readonly transcriptEmbedder?: QueryEmbedder | undefined;
  readonly limits?: Partial<QueryVectorLimits>;
  /** Milliseconds; injectable for tests. */
  readonly now?: () => number;
  readonly logger?: Pick<Logger, 'warn'>;
}

type Outcome =
  | { readonly status: 'on'; readonly vector: readonly number[] }
  | { readonly status: 'unavailable'; readonly reason: 'timeout' | 'error' };

/** The query vectors of one execution environment (module scope in Lambda). */
export function queryVectors(options: QueryVectorOptions): QueryVectors {
  const limits: QueryVectorLimits = { ...QUERY_VECTOR_LIMITS, ...options.limits };
  const imageModel = options.embedder.model;
  if (!isImageSearchModel(imageModel)) throw new Error(`No image search for ${imageModel} rows`);
  const transcriptModel = options.transcriptEmbedder?.model;
  if (transcriptModel !== undefined && !isTranscriptSearchModel(transcriptModel)) {
    throw new Error(`No transcript search for ${transcriptModel} rows`);
  }
  const now = options.now ?? (() => Date.now());
  /** Vectors by list and text, in one cache. */
  const cache = new Map<string, readonly number[]>();
  const inFlight = new Map<string, Promise<Outcome>>();
  let tokens = limits.burst;
  let refilledAt = now();
  let failures = 0;
  let openUntil = 0;
  let warnedAt = Number.NEGATIVE_INFINITY;

  const unavailable = (reason: UnavailableReason) => {
    // Under load this would log every search: once a minute is enough to see it.
    if (now() - warnedAt >= 60_000) {
      warnedAt = now();
      options.logger?.warn('Content matching unavailable; keyword results only', { reason });
    }
    return { status: 'unavailable', reason } as const;
  };

  /** `n` tokens, or none when fewer are left. */
  const takeTokens = (n: number): boolean => {
    const at = now();
    tokens = Math.min(limits.burst, tokens + ((at - refilledAt) / 1000) * limits.callsPerSecond);
    refilledAt = at;
    if (tokens < n) return false;
    tokens -= n;
    return true;
  };

  const remember = (key: string, vector: readonly number[]) => {
    cache.delete(key);
    cache.set(key, vector);
    if (cache.size > limits.cacheSize) {
      const oldest = cache.keys().next();
      if (oldest.done !== true) cache.delete(oldest.value);
    }
  };

  /** One Bedrock call, settled once for everyone waiting on it. */
  const embed = async (
    embedder: QueryEmbedder,
    key: string,
    text: string,
    timeoutMs: number,
  ): Promise<Outcome> => {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const vector = await Promise.race([
        embedder.embed(text, signal),
        new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => {
            reject(new Error(`no query vector within ${String(timeoutMs)} ms`));
          });
        }),
      ]);
      failures = 0;
      remember(key, vector);
      return { status: 'on', vector };
    } catch (error) {
      failures += 1;
      if (failures >= limits.breakerFailures) {
        openUntil = now() + limits.breakerCoolDownMs;
        failures = 0;
      }
      const reason = signal.aborted ? 'timeout' : 'error';
      if (reason === 'error') options.logger?.warn('Query embedding failed', { error });
      return { status: 'unavailable', reason };
    } finally {
      inFlight.delete(key);
    }
  };

  interface List {
    readonly embedder: QueryEmbedder;
    readonly key: string;
  }

  type Pending =
    | { readonly cached: readonly number[] }
    | { readonly call: Promise<Outcome> }
    | { readonly unavailable: UnavailableReason };

  /** Each list's vector of `text`: cached, already being fetched, or fetched now. */
  const vectorsOf = (lists: readonly List[], text: string, patient: boolean): Pending[] => {
    const fresh = lists.filter(({ key }) => !cache.has(key) && !inFlight.has(key));
    const refused: UnavailableReason | undefined =
      fresh.length === 0
        ? undefined
        : now() < openUntil
          ? 'circuit-open'
          : !takeTokens(fresh.length)
            ? 'rate-limited'
            : undefined;
    return lists.map(({ embedder, key }) => {
      const cached = cache.get(key);
      if (cached !== undefined) {
        remember(key, cached);
        return { cached };
      }
      let call = inFlight.get(key);
      if (call === undefined) {
        if (refused !== undefined) return { unavailable: refused };
        call = embed(embedder, key, text, patient ? limits.patientTimeoutMs : limits.timeoutMs);
        inFlight.set(key, call);
      }
      return { call };
    });
  };

  const settle = async <Model extends string>(
    pending: Pending | undefined,
    model: Model,
  ): Promise<QueryVector<Model>> => {
    if (pending === undefined) return { status: 'off' };
    if ('cached' in pending) return { status: 'on', model, vector: pending.cached, cached: true };
    if ('unavailable' in pending) return unavailable(pending.unavailable);
    const outcome = await pending.call;
    return outcome.status === 'on'
      ? { ...outcome, model, cached: false }
      : unavailable(outcome.reason);
  };

  return {
    async vectorsFor(q, request = {}) {
      const text = embeddingText(q, limits);
      if (text === undefined) return { image: { status: 'off' }, transcript: { status: 'off' } };
      const lists: List[] = [{ embedder: options.embedder, key: `image:${text}` }];
      if (options.transcriptEmbedder !== undefined) {
        lists.push({ embedder: options.transcriptEmbedder, key: `transcript:${text}` });
      }
      const [image, transcript] = vectorsOf(lists, text, request.patient === true);
      const [imageVector, transcriptVector] = await Promise.all([
        settle(image, imageModel),
        settle(transcript, (transcriptModel ?? 'nova-mme-1024') as TranscriptSearchModel),
      ]);
      return { image: imageVector, transcript: transcriptVector };
    },
  };
}
