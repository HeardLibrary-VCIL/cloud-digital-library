import type { Logger } from '@aws-lambda-powertools/logger';
import { refreshBrowseFacets, refreshSearchSuggestions, type Database } from '@cdl/db';
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { z } from 'zod';

/**
 * The browse-facets refresher (ADR 0046): work and collection changes from the stage bus reach
 * its queue, batched for `BROWSE_FACETS_WINDOW_SECONDS` (layout.ts), and each batch counts the browse facets
 * again (`refreshBrowseFacets`), unless a refresh that started after the batch's newest change
 * already counted it (another batch's, while this one waited for the lock). Then it reads the
 * suggestions while typing again (`refreshSearchSuggestions`, ADR 0053), on the same terms. The
 * events say only that something changed: every refresh reads every public document as it is,
 * so duplicates, replays and events out of order change nothing.
 */

/** Allowance for the difference between the bus's event times and the database's clock. */
export const CLOCK_ALLOWANCE_MS = 1_000;

const BusEvent = z.object({ time: z.string(), 'detail-type': z.string() });

export interface BrowseFacetsDeps {
  readonly db: Database;
  readonly logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  /** Milliseconds since the epoch (tests set it). */
  readonly now?: () => number;
}

/**
 * The time by which a batch's changes had committed: its newest event's time on the bus (the
 * relay publishes after the commit), plus the clock allowance. A message without a readable time
 * counts as changed now.
 */
export function changedBefore(event: Pick<SQSEvent, 'Records'>, now: number): Date {
  let newest = 0;
  for (const record of event.Records) {
    let time = Number.NaN;
    try {
      const parsed = BusEvent.safeParse(JSON.parse(record.body));
      if (parsed.success) time = Date.parse(parsed.data.time);
    } catch {
      // Not JSON: as if it changed now.
    }
    newest = Math.max(newest, Number.isNaN(time) ? now : time);
  }
  return new Date(newest + CLOCK_ALLOWANCE_MS);
}

/**
 * One SQS batch, at most one refresh of each. If either fails, every message is reported back
 * (a refresh already done is then skipped on redelivery), so SQS
 * redelivers the batch and, after five receives, moves it to the dead-letter queue. Invoked
 * without records (by hand, `{}`, after writes that bypassed the outbox), it always refreshes.
 */
export async function handleBrowseFacetEvents(
  deps: BrowseFacetsDeps,
  event: Partial<Pick<SQSEvent, 'Records'>>,
): Promise<SQSBatchResponse> {
  const records = event.Records ?? [];
  const now = deps.now ?? Date.now;
  const before = records.length > 0 ? changedBefore({ Records: records }, now()) : undefined;
  const start = now();
  try {
    const result = await refreshBrowseFacets(deps.db, { changedBefore: before });
    deps.logger.info(result.refreshed ? 'Browse facets refreshed' : 'Browse facets already fresh', {
      events: records.length,
      changedBefore: before?.toISOString(),
      scopes: result.scopes,
      ms: now() - start,
    });
    const suggestionsStart = now();
    const suggestions = await refreshSearchSuggestions(deps.db, { changedBefore: before });
    deps.logger.info(
      suggestions.refreshed ? 'Search suggestions refreshed' : 'Search suggestions already fresh',
      {
        events: records.length,
        changedBefore: before?.toISOString(),
        headings: suggestions.headings,
        written: suggestions.written,
        removed: suggestions.removed,
        ms: now() - suggestionsStart,
      },
    );
    return { batchItemFailures: [] };
  } catch (error) {
    deps.logger.error('Browse facets or suggestions refresh failed; it will be retried', {
      error,
    });
    if (records.length === 0) throw error;
    return {
      batchItemFailures: records.map((record) => ({ itemIdentifier: record.messageId })),
    };
  }
}
