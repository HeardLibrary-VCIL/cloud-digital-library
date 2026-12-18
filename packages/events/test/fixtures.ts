import { fileSets, workDocuments, works, type Database } from '@cdl/db';

/** A unit 1,024-d vector pointing mostly along `axis`. */
export function unit(axis: number, wobble = 0): number[] {
  const v = Array.from({ length: 1024 }, (_, i) => (i === axis ? 1 : wobble * Math.sin(i + axis)));
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
}

export const digest = (n: number) => n.toString(16).padStart(64, '0');

let count = 0;

/** A work with one finished access image (pyramid and digest set), public unless asked. */
export async function addImage(
  db: Database,
  options: { readonly isPublic?: boolean; readonly mediaKind?: 'image' | 'video' } = {},
) {
  const n = (count += 1);
  const [work] = await db
    .insert(works)
    .values({ accessionNumber: `ev-${n}`, profileVersion: '0' })
    .returning();
  if (!work) throw new Error('no work');
  await db
    .insert(workDocuments)
    .values({ workId: work.id, doc: {}, isPublic: options.isPublic ?? true });
  const [fileSet] = await db
    .insert(fileSets)
    .values({
      workId: work.id,
      role: 'A',
      rank: 1,
      accessionNumber: `ev-${n}-1`,
      mediaKind: options.mediaKind ?? 'image',
      status: 'complete',
      sha256: digest(n),
      pyramidKey: `pyramids/ev-${n}.tif`,
      width: 3000,
      height: 750,
    })
    .returning();
  if (!fileSet) throw new Error('no file set');
  return { workId: work.id, fileSetId: fileSet.id, sha256: digest(n) };
}

/** The SQS message the stage bus delivers for a finished file set. */
export function fileSetAddedMessage(fileSetId: string, messageId: string) {
  return {
    messageId,
    body: JSON.stringify({
      version: '0',
      id: `event-${messageId}`,
      source: 'cdl.db',
      'detail-type': 'work.changed',
      detail: {
        id: '0190a000-0000-7000-8000-000000000001',
        version: 1,
        change: 'file-set-added',
        actor: 'ingest',
        fileSetId,
        outboxId: 1,
        aggregate: 'work',
        occurredAt: '2026-10-27T00:00:00.000Z',
      },
    }),
  };
}

export const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};
