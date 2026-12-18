import { describe, expect, it } from 'vitest';
import {
  embeddingText,
  IMAGE_MATCH_FLOORS,
  queryVectors,
  TRANSCRIPT_MATCH_FLOORS,
  type QueryVectorLimits,
  type QueryVectors,
} from '../src/query-vectors.js';
import {
  novaTranscriptQueryEmbedder,
  novaTranscriptQueryRequest,
} from '../src/transcript-query-embedder.js';

/** The limits on what anonymous searches can spend on Bedrock (S14b, ADR 0041). */

/** The image vector of a query. */
const imageOf = async (vectors: QueryVectors, q: string, options?: { patient?: boolean }) =>
  (await vectors.vectorsFor(q, options)).image;

function harness(
  limits: Partial<QueryVectorLimits> = {},
  embed: (text: string, signal?: AbortSignal) => Promise<number[]> = (text) =>
    Promise.resolve([text.length]),
) {
  let clock = 1_000_000;
  const calls: string[] = [];
  const vectors = queryVectors({
    embedder: {
      model: 'nova-mme-1024',
      embed: (text, signal) => {
        calls.push(text);
        return embed(text, signal);
      },
    },
    limits,
    now: () => clock,
  });
  return {
    vectors,
    calls,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('match floors', () => {
  it('are the calibrated settings (ADR 0041 for images, ADR 0050 for transcripts)', () => {
    expect(IMAGE_MATCH_FLOORS).toEqual({ 'nova-mme-1024': 0.24, 'nova-mme-3072': 0.21 });
    // Above the 0.40-0.47 any English query scores against narration, under the 0.577 of the
    // weakest demo paraphrase.
    expect(TRANSCRIPT_MATCH_FLOORS).toEqual({ 'nova-mme-1024': 0.5 });
  });
});

describe('embeddingText', () => {
  it('embeds the words, not the search syntax', () => {
    expect(embeddingText('  The   LION ')).toBe('the lion');
    expect(embeddingText('lion -cartoon')).toBe('lion');
    expect(embeddingText('"a girl" or dog')).toBe('a girl dog');
    expect(embeddingText('truck -"red car"')).toBe('truck');
  });

  it('embeds from the same parse as the keyword lists: NOT, a lone minus, curly quotes', () => {
    expect(embeddingText('"Pike\'s Peak" NOT "Wilson Peak"')).toBe("pike's peak");
    expect(embeddingText('"Pike\'s Peak" - "Wilson Peak"')).toBe("pike's peak");
    expect(embeddingText('“Pike’s Peak” AND “Summit”')).toBe("pike's peak summit");
    expect(embeddingText('Photographs of “Pikes Peak”')).toBe('photographs of pikes peak');
  });

  it('leaves nothing to embed for exclusions only or a single character', () => {
    expect(embeddingText('-lion')).toBeUndefined();
    expect(embeddingText('a')).toBeUndefined();
    expect(embeddingText('"" or -')).toBeUndefined();
  });

  it('cuts long queries to 200 characters', () => {
    expect(embeddingText('word '.repeat(100))?.length).toBeLessThanOrEqual(200);
  });
});

describe('queryVectors', () => {
  it('calls the model once per query text, then answers from the cache', async () => {
    const { vectors, calls } = harness();
    const on = { status: 'on', model: 'nova-mme-1024', vector: [4] };
    expect(await imageOf(vectors, 'Lion')).toEqual({ ...on, cached: false });
    expect(await imageOf(vectors, 'lion')).toEqual({ ...on, cached: true });
    expect(await imageOf(vectors, 'lion -cartoon')).toMatchObject({ cached: true });
    expect(calls).toEqual(['lion']);
  });

  it('shares one call between identical queries in flight', async () => {
    let release: (vector: number[]) => void = () => undefined;
    const { vectors, calls } = harness({}, () => new Promise((resolve) => (release = resolve)));
    const both = Promise.all([imageOf(vectors, 'deer'), imageOf(vectors, 'Deer')]);
    release([1]);
    expect((await both).map((v) => v.status)).toEqual(['on', 'on']);
    expect(calls).toEqual(['deer']);
  });

  it('forgets the least recently used vector past its size', async () => {
    const { vectors, calls } = harness({ cacheSize: 2 });
    await imageOf(vectors, 'one');
    await imageOf(vectors, 'two');
    await imageOf(vectors, 'one');
    await imageOf(vectors, 'three');
    await imageOf(vectors, 'one');
    await imageOf(vectors, 'two');
    expect(calls).toEqual(['one', 'two', 'three', 'two']);
  });

  it('is keyword only past the rate, and recovers as tokens refill', async () => {
    const { vectors, calls, advance } = harness({ burst: 2, callsPerSecond: 1 });
    expect((await imageOf(vectors, 'a1')).status).toBe('on');
    expect((await imageOf(vectors, 'a2')).status).toBe('on');
    expect(await imageOf(vectors, 'a3')).toEqual({
      status: 'unavailable',
      reason: 'rate-limited',
    });
    // Cached queries cost no token.
    expect((await imageOf(vectors, 'a1')).status).toBe('on');
    advance(1000);
    expect((await imageOf(vectors, 'a3')).status).toBe('on');
    expect(calls).toEqual(['a1', 'a2', 'a3']);
  });

  it('stops calling for a while after failures in a row', async () => {
    const { vectors, calls, advance } = harness(
      { breakerFailures: 2, breakerCoolDownMs: 30_000 },
      () => Promise.reject(new Error('ThrottlingException')),
    );
    expect(await imageOf(vectors, 'b1')).toEqual({ status: 'unavailable', reason: 'error' });
    expect(await imageOf(vectors, 'b2')).toEqual({ status: 'unavailable', reason: 'error' });
    expect(await imageOf(vectors, 'b3')).toEqual({
      status: 'unavailable',
      reason: 'circuit-open',
    });
    advance(30_000);
    expect((await imageOf(vectors, 'b3')).status).toBe('unavailable');
    expect(calls).toEqual(['b1', 'b2', 'b3']);
  });

  it('gives up after its time, and waits longer for a cursor', async () => {
    const slow = (ms: number) => () =>
      new Promise<number[]>((resolve) => {
        setTimeout(() => {
          resolve([1]);
        }, ms);
      });
    const { vectors } = harness({ timeoutMs: 20, patientTimeoutMs: 500 }, slow(80));
    expect(await imageOf(vectors, 'c1')).toEqual({ status: 'unavailable', reason: 'timeout' });
    expect((await imageOf(vectors, 'c2', { patient: true })).status).toBe('on');
  });

  it('aborts the model call when it gives up', async () => {
    let aborted = false;
    const { vectors } = harness(
      { timeoutMs: 10 },
      (_, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        }),
    );
    expect((await imageOf(vectors, 'd1')).status).toBe('unavailable');
    expect(aborted).toBe(true);
  });

  it('refuses an embedder whose rows search cannot compare with', () => {
    expect(() =>
      queryVectors({ embedder: { model: 'titan-512', embed: () => Promise.resolve([]) } }),
    ).toThrow(/No image search for titan-512/);
  });

  it('does not call the model when nothing is left to embed', async () => {
    const { vectors, calls } = harness();
    expect(await imageOf(vectors, '-lion')).toEqual({ status: 'off' });
    expect(calls).toEqual([]);
  });
});

describe('queryVectors with a transcript embedder', () => {
  function both(limits: Partial<QueryVectorLimits> = {}, failing = false) {
    const calls: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let inFlight = 0;
    let most = 0;
    const embedder = (list: string, model: string) => ({
      model,
      embed: async (text: string) => {
        calls.push(`${list}:${text}`);
        inFlight += 1;
        most = Math.max(most, inFlight);
        await gate;
        inFlight -= 1;
        if (failing) throw new Error('ThrottlingException');
        return list === 'image' ? [1, 2, 3] : [4, 5];
      },
    });
    const vectors = queryVectors({
      embedder: embedder('image', 'nova-mme-3072'),
      transcriptEmbedder: embedder('transcript', 'nova-mme-1024'),
      limits,
      now: () => 1_000_000,
    });
    return { vectors, calls, release, most: () => most };
  }

  it('asks for both vectors in parallel, once each, then answers both from the cache', async () => {
    const { vectors, calls, release, most } = both();
    const first = vectors.vectorsFor('Airship');
    release();
    expect(await first).toEqual({
      image: { status: 'on', model: 'nova-mme-3072', vector: [1, 2, 3], cached: false },
      transcript: { status: 'on', model: 'nova-mme-1024', vector: [4, 5], cached: false },
    });
    expect(most()).toBe(2);
    expect(await vectors.vectorsFor('airship')).toMatchObject({
      image: { cached: true },
      transcript: { cached: true },
    });
    expect(calls).toEqual(['image:airship', 'transcript:airship']);
  });

  it('takes a token per vector it needs, all or none', async () => {
    const { vectors, calls, release } = both({ burst: 3, callsPerSecond: 0 });
    release();
    expect((await vectors.vectorsFor('one')).transcript.status).toBe('on');
    // One token left, two needed: neither is asked for.
    expect(await vectors.vectorsFor('two')).toEqual({
      image: { status: 'unavailable', reason: 'rate-limited' },
      transcript: { status: 'unavailable', reason: 'rate-limited' },
    });
    expect(calls).toEqual(['image:one', 'transcript:one']);
  });

  it('counts both calls against one breaker', async () => {
    const { vectors, release } = both({ breakerFailures: 2 }, true);
    release();
    expect(await vectors.vectorsFor('aa')).toEqual({
      image: { status: 'unavailable', reason: 'error' },
      transcript: { status: 'unavailable', reason: 'error' },
    });
    expect((await vectors.vectorsFor('bb')).transcript).toEqual({
      status: 'unavailable',
      reason: 'circuit-open',
    });
  });

  it('has no transcript vector without a transcript embedder, and refuses unknown rows', async () => {
    const { vectors } = harness();
    expect((await vectors.vectorsFor('lion')).transcript).toEqual({ status: 'off' });
    expect(() =>
      queryVectors({
        embedder: { model: 'nova-mme-3072', embed: () => Promise.resolve([]) },
        transcriptEmbedder: { model: 'nova-mme-3072', embed: () => Promise.resolve([]) },
      }),
    ).toThrow(/No transcript search for nova-mme-3072/);
  });
});

describe('novaTranscriptQueryEmbedder', () => {
  it('asks Nova MME for a 1,024-d TEXT_RETRIEVAL vector', async () => {
    const sent: { modelId?: string; body?: Uint8Array }[] = [];
    const embedder = novaTranscriptQueryEmbedder({
      send: (command: { input: { modelId?: string; body?: Uint8Array } }) => {
        sent.push(command.input);
        const embedding = Array.from({ length: 1024 }, (_, i) => i / 1024);
        return Promise.resolve({
          body: new TextEncoder().encode(JSON.stringify({ embeddings: [{ embedding }] })),
        });
      },
    });
    expect(embedder.model).toBe('nova-mme-1024');
    expect(await embedder.embed('an airship')).toHaveLength(1024);
    expect(sent[0]?.modelId).toBe('amazon.nova-2-multimodal-embeddings-v1:0');
    expect(JSON.parse(new TextDecoder().decode(sent[0]?.body))).toEqual(
      novaTranscriptQueryRequest('an airship', 1024),
    );
    expect(novaTranscriptQueryRequest('an airship', 1024).singleEmbeddingParams).toMatchObject({
      embeddingPurpose: 'TEXT_RETRIEVAL',
      embeddingDimension: 1024,
    });
  });

  it('refuses a vector of another size', async () => {
    const embedder = novaTranscriptQueryEmbedder({
      send: () =>
        Promise.resolve({
          body: new TextEncoder().encode(JSON.stringify({ embeddings: [{ embedding: [1, 2] }] })),
        }),
    });
    await expect(embedder.embed('x y')).rejects.toThrow(/returned 2 dimensions/);
  });
});
