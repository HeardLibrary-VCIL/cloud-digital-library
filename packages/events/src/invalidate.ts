import type { Logger } from '@aws-lambda-powertools/logger';
import { CreateInvalidationCommand, type CloudFrontClient } from '@aws-sdk/client-cloudfront';
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { EVENT_SOURCE, PUBLIC_API_BASE_PATH } from './layout.js';

/**
 * The CloudFront invalidator (S11b, ADR 0042): after an edit reaches the stage bus (through its
 * SQS queue), it invalidates the stage distribution's cached Public API answers the edit made
 * stale: the work or collection read, the IIIF manifest or collection (cached five minutes), and
 * search once a cascade rebuilt documents after their collection's commit. Answers cached 60 s
 * that nothing else touches expire on their own. It never reads the database.
 *
 * One invalidation per SQS batch; past `MAX_INVALIDATION_PATHS` paths it invalidates the whole
 * Public API (one wildcard) instead, so a bulk change costs one path, not thousands.
 */

/** A bus event as the invalidator reads it. */
export interface ChangeEvent {
  readonly detailType: 'work.changed' | 'collection.changed';
  readonly id: string;
  readonly change: string;
  readonly outboxId: number;
  /** The member, for `collection.changed member-*`. */
  readonly workId?: string | undefined;
  readonly fields?: readonly string[] | undefined;
}

/** More paths than this in one batch invalidate `/api/v1/*` instead. */
export const MAX_INVALIDATION_PATHS = 15;

/** Every cached Public API answer, IIIF Presentation included: one wildcard path. */
export const ALL_PUBLIC_API_PATHS = `${PUBLIC_API_BASE_PATH}/*`;

/**
 * Work fields that change how IIIF collections list the work: its label (MODS), whether it is
 * listed (published, visibility) and its thumbnail (the file set order).
 */
const LISTING_FIELDS = new Set(['mods', 'published', 'visibility', 'fileSetOrder']);

const api = (path: string) => `${PUBLIC_API_BASE_PATH}${path}`;

const work = (id: string) => [api(`/works/${id}`), api(`/iiif/manifests/${id}`)];

/** The paths one event makes stale (wildcards only at the end, as CloudFront allows). */
export function stalePaths(event: ChangeEvent): string[] {
  if (event.detailType === 'work.changed') {
    switch (event.change) {
      case 'updated':
      case 'deleted': {
        const listed =
          event.change === 'deleted' ||
          event.fields === undefined ||
          event.fields.some((field) => LISTING_FIELDS.has(field));
        return [...work(event.id), ...(listed ? [api('/iiif/collections/*')] : [])];
      }
      // Rebuilt after its collection's commit (the cascade): search may have cached the old.
      case 'document-rebuilt':
        return [...work(event.id), api('/search*')];
      // New works and file sets: nothing public was cached that the TTLs do not cover.
      default:
        return [];
    }
  }
  switch (event.change) {
    case 'updated':
      // The list, with its titles and thumbnails, and every read of the collection.
      return [api('/collections*'), api(`/iiif/collections/${event.id}`)];
    case 'deleted':
      // The memberships went with the collection, so its former members' reads, manifests
      // (`partOf`) and search cannot be named one by one: wildcards (deletes are rare).
      return [
        api('/collections*'),
        api(`/iiif/collections/${event.id}`),
        api('/works/*'),
        api('/iiif/manifests/*'),
        api('/search*'),
      ];
    case 'member-added':
    case 'member-removed':
      return [
        api('/collections*'),
        api(`/iiif/collections/${event.id}`),
        // The work's read and manifest name its collections (`partOf`).
        ...(event.workId !== undefined ? work(event.workId) : []),
      ];
    case 'member-moved':
      return [api('/collections*'), api(`/iiif/collections/${event.id}`)];
    default:
      return [];
  }
}

/**
 * The paths of a batch, deduplicated and sorted, without those a wildcard of the batch covers;
 * the one wildcard over the Public API past the cap.
 */
export function invalidationPaths(events: readonly ChangeEvent[]): string[] {
  const unique = [...new Set(events.flatMap(stalePaths))];
  const prefixes = unique.filter((path) => path.endsWith('*')).map((path) => path.slice(0, -1));
  const paths = unique
    .filter((path) => !prefixes.some((prefix) => path !== `${prefix}*` && path.startsWith(prefix)))
    .sort();
  return paths.length > MAX_INVALIDATION_PATHS ? [ALL_PUBLIC_API_PATHS] : paths;
}

/** Invalidates paths; `reference` is the same for the same events (CloudFront's dedupe key). */
export type Invalidator = (paths: readonly string[], reference: string) => Promise<void>;

/**
 * Waits before retrying when CloudFront has too many invalidations in progress (a burst during a
 * large cascade): 2, 4 and 8 s, within the function's 30 s.
 */
export const IN_PROGRESS_RETRY_DELAYS_MS = [2_000, 4_000, 8_000] as const;

const errorName = (error: unknown) => (error instanceof Error ? error.name : undefined);

/** An invalidator on one distribution. */
export function cloudFrontInvalidator(
  client: CloudFrontClient,
  distributionId: string,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Invalidator {
  return async (paths, reference) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await client.send(
          new CreateInvalidationCommand({
            DistributionId: distributionId,
            InvalidationBatch: {
              CallerReference: reference,
              Paths: { Quantity: paths.length, Items: [...paths] },
            },
          }),
        );
        return;
      } catch (error) {
        // The same reference with other paths: these events were invalidated before (a
        // redelivery after a change of rules).
        if (errorName(error) === 'InvalidationBatchAlreadyExists') return;
        const delay = IN_PROGRESS_RETRY_DELAYS_MS[attempt];
        if (errorName(error) !== 'TooManyInvalidationsInProgress' || delay === undefined) {
          throw error;
        }
        await sleep(delay);
      }
    }
  };
}

/** The reference of a batch: its outbox ids, so a redelivered batch is not invalidated twice. */
export function invalidationReference(events: readonly ChangeEvent[]): string {
  const ids = [...new Set(events.map((event) => event.outboxId))].sort((a, b) => a - b);
  return `cdl-${createHash('sha256').update(ids.join(',')).digest('hex').slice(0, 32)}`;
}

const BusEvent = z.object({
  source: z.literal(EVENT_SOURCE),
  'detail-type': z.enum(['work.changed', 'collection.changed']),
  detail: z.object({
    id: z.uuid(),
    change: z.string(),
    outboxId: z.number().int(),
    workId: z.uuid().optional(),
    fields: z.array(z.string()).optional(),
  }),
});

export interface InvalidateDeps {
  readonly invalidate: Invalidator;
  readonly logger: Pick<Logger, 'info' | 'warn' | 'error'>;
}

/**
 * One SQS batch, one invalidation. If CloudFront refuses it (throttling, too many invalidations
 * in progress), every message of the batch is reported back so SQS redelivers it and, after five
 * receives, moves it to the dead-letter queue.
 */
export async function handleInvalidationEvents(
  deps: InvalidateDeps,
  event: Pick<SQSEvent, 'Records'>,
): Promise<SQSBatchResponse> {
  const events: ChangeEvent[] = [];
  const messageIds: string[] = [];
  for (const record of event.Records) {
    let body: unknown;
    try {
      body = JSON.parse(record.body);
    } catch {
      body = undefined;
    }
    const parsed = BusEvent.safeParse(body);
    if (!parsed.success) {
      deps.logger.warn('Ignoring a message that is not a work or collection change', {
        messageId: record.messageId,
      });
      continue;
    }
    const { detail } = parsed.data;
    events.push({ ...detail, detailType: parsed.data['detail-type'] });
    messageIds.push(record.messageId);
  }
  const paths = invalidationPaths(events);
  if (paths.length === 0) return { batchItemFailures: [] };
  try {
    await deps.invalidate(paths, invalidationReference(events));
  } catch (error) {
    deps.logger.error('Invalidation failed; it will be retried', { error, paths });
    return { batchItemFailures: messageIds.map((id) => ({ itemIdentifier: id })) };
  }
  deps.logger.info('Invalidated', { events: events.length, paths });
  return { batchItemFailures: [] };
}
