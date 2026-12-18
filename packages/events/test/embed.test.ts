import { contentEmbeddings, fileSets, nearestPublicImages, type Database } from '@cdl/db';
import { createTestDatabase, type TestDatabase } from '@cdl/db/pglite';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  backfillImages,
  handleEmbedEvents,
  RefusedInputError,
  type EmbedDeps,
  type ImageEmbedder,
  type ImageSource,
} from '../src/index.js';
import { addImage, digest, fileSetAddedMessage, silentLogger, unit } from './fixtures.js';

/** The content embedder (S14a, ADR 0040) on PGlite, with a fake image service and model. */

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.close();
});

interface Fakes {
  readonly deps: EmbedDeps;
  readonly fetched: string[];
  readonly requested: Parameters<ImageSource['jpeg']>[0][];
  readonly embedded: number;
}

/** Each file set's image is its id; the fake model maps it to a fixed unit vector. */
function fakes(
  db: Database,
  behaviour: {
    readonly vectorOf?: (fileSetId: string) => number[];
    readonly image?: (fileSetId: string) => Promise<Uint8Array>;
    readonly embed?: (jpeg: Uint8Array) => Promise<number[]>;
  } = {},
): Fakes {
  const fetched: string[] = [];
  const requested: Parameters<ImageSource['jpeg']>[0][] = [];
  let embedded = 0;
  const images: ImageSource = {
    jpeg: async (image) => {
      const { fileSetId } = image;
      fetched.push(fileSetId);
      requested.push(image);
      return behaviour.image ? behaviour.image(fileSetId) : new TextEncoder().encode(fileSetId);
    },
  };
  const embedder: ImageEmbedder = {
    model: 'nova-mme-1024',
    dimension: 1024,
    embed: async (jpeg) => {
      embedded += 1;
      if (behaviour.embed) return behaviour.embed(jpeg);
      const id = new TextDecoder().decode(jpeg);
      return behaviour.vectorOf ? behaviour.vectorOf(id) : unit(id.charCodeAt(id.length - 1));
    },
  };
  return {
    deps: { db, images, embedder, logger: silentLogger },
    fetched,
    requested,
    get embedded() {
      return embedded;
    },
  };
}

async function rowsOf(fileSetId: string) {
  return t.db.select().from(contentEmbeddings).where(eq(contentEmbeddings.fileSetId, fileSetId));
}

describe('handleEmbedEvents', () => {
  it('embeds a finished image once, however often its event is delivered', async () => {
    const image = await addImage(t.db);
    const f = fakes(t.db);
    const response = await handleEmbedEvents(f.deps, {
      Records: [
        fileSetAddedMessage(image.fileSetId, 'm1'),
        fileSetAddedMessage(image.fileSetId, 'm2'),
      ] as never,
    });
    expect(response.batchItemFailures).toEqual([]);
    expect(f.fetched).toEqual([image.fileSetId]);
    // The image's size goes to the image source, which picks a IIIF size that needs no upscaling.
    expect(f.requested[0]).toMatchObject({ fileSetId: image.fileSetId, width: 3000, height: 750 });
    const [row] = await rowsOf(image.fileSetId);
    expect(row).toMatchObject({
      kind: 'image',
      model: 'nova-mme-1024',
      recipe: 'img-v1',
      error: null,
    });

    // A replay later: the stored hash is current, so neither the image service nor the model is called.
    const again = fakes(t.db);
    await handleEmbedEvents(again.deps, {
      Records: [fileSetAddedMessage(image.fileSetId, 'm3')] as never,
    });
    expect(again.fetched).toEqual([]);
    expect(again.embedded).toBe(0);
  });

  it('records a refused input as the outcome and acknowledges the message', async () => {
    const image = await addImage(t.db);
    const f = fakes(t.db, {
      embed: () => Promise.reject(new RefusedInputError('model-refused', 'ValidationException')),
    });
    const response = await handleEmbedEvents(f.deps, {
      Records: [fileSetAddedMessage(image.fileSetId, 'r1')] as never,
    });
    expect(response.batchItemFailures).toEqual([]);
    expect((await rowsOf(image.fileSetId))[0]).toMatchObject({
      embedding: null,
      error: { code: 'model-refused', message: 'ValidationException' },
    });
  });

  it('reports retryable failures per message and stores nothing for them', async () => {
    const good = await addImage(t.db);
    const flaky = await addImage(t.db);
    const f = fakes(t.db, {
      image: (id) =>
        id === flaky.fileSetId
          ? Promise.reject(new Error('IIIF answered 503'))
          : Promise.resolve(new TextEncoder().encode(id)),
    });
    const response = await handleEmbedEvents(f.deps, {
      Records: [
        fileSetAddedMessage(good.fileSetId, 'g1'),
        fileSetAddedMessage(flaky.fileSetId, 'f1'),
        fileSetAddedMessage(flaky.fileSetId, 'f2'),
      ] as never,
    });
    expect(response.batchItemFailures).toEqual([
      { itemIdentifier: 'f1' },
      { itemIdentifier: 'f2' },
    ]);
    expect(await rowsOf(good.fileSetId)).toHaveLength(1);
    expect(await rowsOf(flaky.fileSetId)).toEqual([]);
  });

  it('treats a wrong-sized vector as a retryable failure', async () => {
    const image = await addImage(t.db);
    const f = fakes(t.db, { embed: () => Promise.resolve([1, 2, 3]) });
    const response = await handleEmbedEvents(f.deps, {
      Records: [fileSetAddedMessage(image.fileSetId, 'w1')] as never,
    });
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: 'w1' }]);
  });

  it('does not store a vector of a master replaced while it was embedded', async () => {
    const image = await addImage(t.db);
    const f = fakes(t.db, {
      embed: async () => {
        await t.db
          .update(fileSets)
          .set({ sha256: digest(987_654) })
          .where(eq(fileSets.id, image.fileSetId));
        return unit(9);
      },
    });
    const response = await handleEmbedEvents(f.deps, {
      Records: [fileSetAddedMessage(image.fileSetId, 's1')] as never,
    });
    expect(response.batchItemFailures).toEqual([]);
    expect(await rowsOf(image.fileSetId)).toEqual([]);
  });

  it('skips non-images and ignores messages that are not file-set-added events', async () => {
    const video = await addImage(t.db, { mediaKind: 'video' });
    const f = fakes(t.db);
    const response = await handleEmbedEvents(f.deps, {
      Records: [
        fileSetAddedMessage(video.fileSetId, 'v1'),
        { messageId: 'x1', body: 'not json' },
        {
          messageId: 'x2',
          body: JSON.stringify({
            source: 'cdl.db',
            'detail-type': 'work.changed',
            detail: { change: 'updated' },
          }),
        },
      ] as never,
    });
    expect(response.batchItemFailures).toEqual([]);
    expect(f.fetched).toEqual([]);
  });

  it('embeds private works too, which search then leaves out', async () => {
    const fresh = await createTestDatabase();
    try {
      const shown = await addImage(fresh.db);
      const hidden = await addImage(fresh.db, { isPublic: false });
      const f = fakes(fresh.db, {
        vectorOf: (id) => (id === hidden.fileSetId ? unit(42) : unit(42, 0.2)),
      });
      await handleEmbedEvents(f.deps, {
        Records: [
          fileSetAddedMessage(shown.fileSetId, 'p1'),
          fileSetAddedMessage(hidden.fileSetId, 'p2'),
        ] as never,
      });
      const stored = await fresh.db.select().from(contentEmbeddings);
      expect(stored).toHaveLength(2);
      const hits = await nearestPublicImages(fresh.db, unit(42), 10);
      expect(hits.map((hit) => hit.fileSetId)).toEqual([shown.fileSetId]);
    } finally {
      await fresh.close();
    }
  });
});

describe('backfillImages', () => {
  it('embeds every image without a current vector, page by page, and resumes after a leg', async () => {
    const fresh = await createTestDatabase();
    try {
      const images = [];
      for (let i = 0; i < 5; i += 1) images.push(await addImage(fresh.db));
      await addImage(fresh.db, { mediaKind: 'video' });
      const f = fakes(fresh.db);

      const dry = await backfillImages(
        { ...f.deps, remainingMs: () => 600_000, pageSize: 2 },
        { dryRun: true },
      );
      expect(dry).toEqual({ results: {}, seen: 5 });
      expect(f.embedded).toBe(0);

      // A leg with time for one page only stops with a cursor ...
      let budget = 2;
      const first = await backfillImages(
        { ...f.deps, remainingMs: () => (budget-- > 1 ? 600_000 : 0), pageSize: 2 },
        {},
      );
      expect(first.results).toEqual({ embedded: 2 });
      expect(first.next).toBeDefined();
      // ... and the next leg carries on from it to the end.
      const rest = await backfillImages(
        { ...f.deps, remainingMs: () => 600_000, pageSize: 2 },
        { after: first.next },
      );
      expect(rest).toEqual({ results: { embedded: 3 }, seen: 3 });
      expect(await fresh.db.select().from(contentEmbeddings)).toHaveLength(5);

      // Run again: nothing left, and no model call.
      const again = fakes(fresh.db);
      expect(await backfillImages({ ...again.deps, remainingMs: () => 600_000 }, {})).toEqual({
        results: {},
        seen: 0,
      });
      expect(again.embedded).toBe(0);
    } finally {
      await fresh.close();
    }
  });

  it('re-embeds refused images with retryRefused, and only those', async () => {
    // Demo, 2026-10-27: panoramas IIIF had refused were listed but then counted as current.
    const fresh = await createTestDatabase();
    try {
      const refused = await addImage(fresh.db);
      await addImage(fresh.db);
      const refusing = fakes(fresh.db, {
        image: (id) =>
          id === refused.fileSetId
            ? Promise.reject(new RefusedInputError('image-unrenderable', 'requires upscaling'))
            : Promise.resolve(new TextEncoder().encode(id)),
      });
      const budget = { ...refusing.deps, remainingMs: () => 600_000 };
      expect((await backfillImages(budget, {})).results).toEqual({ embedded: 1, refused: 1 });
      expect((await backfillImages(budget, {})).seen).toBe(0);

      const fixed = fakes(fresh.db);
      const retried = await backfillImages(
        { ...fixed.deps, remainingMs: () => 600_000 },
        { retryRefused: true },
      );
      expect(retried).toEqual({ results: { embedded: 1 }, seen: 1 });
      expect(fixed.fetched).toEqual([refused.fileSetId]);
      const [row] = await fresh.db
        .select()
        .from(contentEmbeddings)
        .where(eq(contentEmbeddings.fileSetId, refused.fileSetId));
      expect(row).toMatchObject({ error: null });
      expect(row?.embedding).not.toBeNull();
    } finally {
      await fresh.close();
    }
  });
});
