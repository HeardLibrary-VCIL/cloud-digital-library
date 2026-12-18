import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  contentEmbeddings,
  fileSets,
  imageContentHash,
  imageEmbeddingCounts,
  imageEmbeddingSources,
  listImagesToEmbed,
  nearestPublicImages,
  needsImageEmbedding,
  upsertImageEmbedding,
  vectorLiteral,
  workDocuments,
  works,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/pglite.js';

/** The value, which the test expects to be there. */
function defined<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) throw new Error('expected a value');
  return value;
}

/** Content embeddings (S14a, ADR 0040): migration 0011's table, its guard and its search. */

const MODEL = 'nova-mme-1024';

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.close();
});

/** A unit 1,024-d vector pointing mostly along `axis`. */
function unit(axis: number, wobble = 0): number[] {
  const v = Array.from({ length: 1024 }, (_, i) => (i === axis ? 1 : wobble * Math.sin(i + axis)));
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
}

const digest = (n: number) => n.toString(16).padStart(64, '0');

let count = 0;
async function addImage(options: { isPublic?: boolean; sha?: number; complete?: boolean } = {}) {
  const n = (count += 1);
  const [work] = await t.db
    .insert(works)
    .values({ accessionNumber: `emb-${n}`, profileVersion: '0' })
    .returning();
  if (!work) throw new Error('no work');
  await t.db
    .insert(workDocuments)
    .values({ workId: work.id, doc: {}, isPublic: options.isPublic ?? true });
  const [fileSet] = await t.db
    .insert(fileSets)
    .values({
      workId: work.id,
      role: 'A',
      rank: 1,
      accessionNumber: `emb-${n}-1`,
      mediaKind: 'image',
      status: options.complete === false ? 'processing' : 'complete',
      sha256: digest(options.sha ?? n),
      pyramidKey: `pyramids/emb-${n}.tif`,
    })
    .returning();
  if (!fileSet) throw new Error('no file set');
  return { workId: work.id, fileSetId: fileSet.id, sha256: fileSet.sha256 ?? '' };
}

describe('imageEmbeddingSources and needsImageEmbedding', () => {
  it('needs a vector until one is stored for the master, and again once the master changes', async () => {
    const image = await addImage();
    const [before] = await imageEmbeddingSources(t.db, [image.fileSetId], MODEL);
    expect(before).toMatchObject({ embeddable: true, storedHash: null, sha256: image.sha256 });
    expect(needsImageEmbedding(defined(before), MODEL)).toBe(true);

    await upsertImageEmbedding(t.db, {
      fileSetId: image.fileSetId,
      sha256: image.sha256,
      model: MODEL,
      outcome: { embedding: unit(1) },
    });
    const [after] = await imageEmbeddingSources(t.db, [image.fileSetId], MODEL);
    expect(after?.storedHash).toBe(imageContentHash(MODEL, image.sha256));
    expect(needsImageEmbedding(defined(after), MODEL)).toBe(false);
    // Another model has no vector yet.
    expect(
      needsImageEmbedding(
        defined((await imageEmbeddingSources(t.db, [image.fileSetId], 'other'))[0]),
        'other',
      ),
    ).toBe(true);

    await t.db
      .update(fileSets)
      .set({ sha256: digest(999) })
      .where(eq(fileSets.id, image.fileSetId));
    const [replaced] = await imageEmbeddingSources(t.db, [image.fileSetId], MODEL);
    expect(needsImageEmbedding(defined(replaced), MODEL)).toBe(true);
  });

  it('marks unfinished, preservation or non-image file sets as not embeddable', async () => {
    const pending = await addImage({ complete: false });
    const preservation = await addImage();
    await t.db.update(fileSets).set({ role: 'P' }).where(eq(fileSets.id, preservation.fileSetId));
    const video = await addImage();
    await t.db.update(fileSets).set({ mediaKind: 'video' }).where(eq(fileSets.id, video.fileSetId));
    const sources = await imageEmbeddingSources(
      t.db,
      [pending.fileSetId, preservation.fileSetId, video.fileSetId],
      MODEL,
    );
    expect(sources.map((s) => s.embeddable)).toEqual([false, false, false]);
    expect(sources.some((s) => needsImageEmbedding(s, MODEL))).toBe(false);
  });

  it('ignores ids that do not exist', async () => {
    expect(
      await imageEmbeddingSources(t.db, ['0190a000-0000-7000-8000-000000000000'], MODEL),
    ).toEqual([]);
    expect(await imageEmbeddingSources(t.db, [], MODEL)).toEqual([]);
  });
});

describe('upsertImageEmbedding', () => {
  it('writes nothing when the master changed after it was read (the guard)', async () => {
    const image = await addImage();
    const written = await upsertImageEmbedding(t.db, {
      fileSetId: image.fileSetId,
      sha256: digest(123_456),
      model: MODEL,
      outcome: { embedding: unit(2) },
    });
    expect(written).toBe(false);
    const rows = await t.db
      .select()
      .from(contentEmbeddings)
      .where(eq(contentEmbeddings.fileSetId, image.fileSetId));
    expect(rows).toEqual([]);
  });

  it('replaces the row of a model in place', async () => {
    const image = await addImage();
    for (const axis of [3, 4]) {
      await upsertImageEmbedding(t.db, {
        fileSetId: image.fileSetId,
        sha256: image.sha256,
        model: MODEL,
        outcome: { embedding: unit(axis) },
      });
    }
    const rows = await t.db
      .select()
      .from(contentEmbeddings)
      .where(eq(contentEmbeddings.fileSetId, image.fileSetId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'image',
      page: null,
      seq: 0,
      recipe: 'img-v1',
      error: null,
    });
    expect(rows[0]?.embedding?.startsWith('[0,0,0,0,1')).toBe(true);
  });

  it('records a refusal so it is not retried until the master changes', async () => {
    const image = await addImage();
    await upsertImageEmbedding(t.db, {
      fileSetId: image.fileSetId,
      sha256: image.sha256,
      model: MODEL,
      outcome: { error: { code: 'model-refused', message: 'ValidationException: bad image' } },
    });
    const [row] = await t.db
      .select()
      .from(contentEmbeddings)
      .where(eq(contentEmbeddings.fileSetId, image.fileSetId));
    expect(row).toMatchObject({ embedding: null, error: { code: 'model-refused' } });
    const [source] = await imageEmbeddingSources(t.db, [image.fileSetId], MODEL);
    expect(source).toMatchObject({ storedRefused: true });
    expect(needsImageEmbedding(defined(source), MODEL)).toBe(false);
    // ... unless the backfill retries refusals, as it does once their cause is fixed.
    expect(needsImageEmbedding(defined(source), MODEL, { retryRefused: true })).toBe(true);
  });

  it('cascades away with the work', async () => {
    const image = await addImage();
    await upsertImageEmbedding(t.db, {
      fileSetId: image.fileSetId,
      sha256: image.sha256,
      model: MODEL,
      outcome: { embedding: unit(5) },
    });
    await t.db.delete(works).where(eq(works.id, image.workId));
    const rows = await t.db
      .select()
      .from(contentEmbeddings)
      .where(eq(contentEmbeddings.fileSetId, image.fileSetId));
    expect(rows).toEqual([]);
  });

  it('refuses a row with neither a vector nor an error', async () => {
    const image = await addImage();
    await expect(
      t.client.query(
        `insert into content_embeddings (work_id, file_set_id, kind, model, recipe, content_hash)
         values ($1, $2, 'image', 'm', 'r', 'h')`,
        [image.workId, image.fileSetId],
      ),
    ).rejects.toThrow(/content_embeddings_outcome_check/);
  });
});

describe('listImagesToEmbed', () => {
  it('pages through embeddable file sets without a current row, hashing as the writer does', async () => {
    const fresh = await createTestDatabase();
    try {
      const add = async (n: number, complete = true) => {
        const [work] = await fresh.db
          .insert(works)
          .values({ accessionNumber: `bf-${n}`, profileVersion: '0' })
          .returning();
        const [fileSet] = await fresh.db
          .insert(fileSets)
          .values({
            workId: defined(work).id,
            role: 'A',
            rank: 1,
            accessionNumber: `bf-${n}-1`,
            mediaKind: 'image',
            status: complete ? 'complete' : 'pending',
            sha256: digest(n),
            pyramidKey: `pyramids/bf-${n}.tif`,
          })
          .returning();
        return defined(fileSet);
      };
      const all = [await add(1), await add(2), await add(3), await add(4, false)];
      const [a, b, c] = all;
      await upsertImageEmbedding(fresh.db, {
        fileSetId: defined(a).id,
        sha256: defined(defined(a).sha256),
        model: MODEL,
        outcome: { embedding: unit(1) },
      });
      await upsertImageEmbedding(fresh.db, {
        fileSetId: defined(b).id,
        sha256: defined(defined(b).sha256),
        model: MODEL,
        outcome: { error: { code: 'model-refused', message: 'no' } },
      });
      expect(await listImagesToEmbed(fresh.db, { model: MODEL, limit: 10 })).toEqual([
        defined(c).id,
      ]);
      expect(
        await listImagesToEmbed(fresh.db, { model: MODEL, limit: 10, retryRefused: true }),
      ).toEqual([defined(b).id, defined(c).id].sort());
      // UUIDv7 ids sort by creation time only to the millisecond: page in id order.
      const ids = [defined(a).id, defined(b).id, defined(c).id].sort();
      expect(await listImagesToEmbed(fresh.db, { model: 'other', limit: 2 })).toEqual(
        ids.slice(0, 2),
      );
      expect(
        await listImagesToEmbed(fresh.db, { model: 'other', limit: 2, after: ids[1] }),
      ).toEqual(ids.slice(2));
      expect(await imageEmbeddingCounts(fresh.db, MODEL)).toEqual({
        embedded: 1,
        refused: 1,
        missing: 1,
      });
    } finally {
      await fresh.close();
    }
  });
});

describe('nearestPublicImages', () => {
  it('returns public images nearest first, even when most near vectors are private', async () => {
    const fresh = await createTestDatabase();
    try {
      const add = async (n: number, isPublic: boolean, vector: number[]) => {
        const [work] = await fresh.db
          .insert(works)
          .values({ accessionNumber: `nn-${n}`, profileVersion: '0' })
          .returning();
        await fresh.db
          .insert(workDocuments)
          .values({ workId: defined(work).id, doc: {}, isPublic });
        const [fileSet] = await fresh.db
          .insert(fileSets)
          .values({
            workId: defined(work).id,
            role: 'A',
            rank: 1,
            accessionNumber: `nn-${n}-1`,
            mediaKind: 'image',
            status: 'complete',
            sha256: digest(n),
            pyramidKey: `pyramids/nn-${n}.tif`,
          })
          .returning();
        await upsertImageEmbedding(fresh.db, {
          fileSetId: defined(fileSet).id,
          sha256: digest(n),
          model: MODEL,
          outcome: { embedding: vector },
        });
        return defined(fileSet).id;
      };
      // Sixty private images right next to the query, two public ones further away.
      for (let n = 1; n <= 60; n += 1) await add(n, false, unit(7, 0.001 * n));
      const near = await add(100, true, unit(7, 0.3));
      const far = await add(101, true, unit(8));
      await fresh.client.exec('analyze content_embeddings');
      const hits = await nearestPublicImages(fresh.db, unit(7), 5);
      expect(hits.map((hit) => hit.fileSetId)).toEqual([near, far]);
      expect(defined(hits[0]).distance).toBeLessThan(defined(hits[1]).distance);
    } finally {
      await fresh.close();
    }
  });
});

describe('vectorLiteral', () => {
  it('writes pgvector text form at halfvec precision', () => {
    expect(vectorLiteral([0.1234567891, -2, 0])).toBe('[0.123457,-2,0]');
  });
});
