import { listImagesToEmbed } from '@cdl/db';
import { embedFileSets, type EmbedDeps, type EmbedResult } from './embed.js';

/**
 * The image backfill (S14a, ADR 0040): embeds every embeddable file set without a current
 * vector for the model, in id order, a page at a time, until done or time runs short. Images
 * ingested before the embedder existed, a model change and refusals worth retrying all go
 * through here; new uploads go through the outbox. Re-running is harmless: current rows are
 * skipped in SQL before any model call.
 */

export interface BackfillRequest {
  /** Resume after this file set id (a previous leg's `next`). */
  readonly after?: string | undefined;
  /** Count what would be embedded without calling the model. */
  readonly dryRun?: boolean | undefined;
  /** Also retry inputs that were refused before. */
  readonly retryRefused?: boolean | undefined;
}

export interface BackfillOutcome {
  readonly results: Partial<Record<EmbedResult, number>>;
  /** File sets looked at (in a dry run: the ones that would be embedded). */
  readonly seen: number;
  /** Where the next leg starts; absent when the backfill finished. */
  readonly next?: string;
}

/** Stop starting pages when fewer than this many milliseconds are left. */
export const BACKFILL_TIME_RESERVE_MS = 30_000;

export async function backfillImages(
  deps: EmbedDeps & { readonly remainingMs: () => number; readonly pageSize?: number },
  request: BackfillRequest,
): Promise<BackfillOutcome> {
  const pageSize = deps.pageSize ?? 20;
  const results: Partial<Record<EmbedResult, number>> = {};
  let after = request.after;
  let seen = 0;
  while (deps.remainingMs() > BACKFILL_TIME_RESERVE_MS) {
    const retryRefused = request.retryRefused ?? false;
    const ids = await listImagesToEmbed(deps.db, {
      model: deps.embedder.model,
      limit: pageSize,
      after,
      retryRefused,
    });
    if (ids.length === 0) return { results, seen };
    seen += ids.length;
    after = ids.at(-1);
    if (request.dryRun === true) continue;
    for (const result of (await embedFileSets(deps, ids, { retryRefused })).values()) {
      results[result] = (results[result] ?? 0) + 1;
    }
  }
  return { results, seen, ...(after !== undefined ? { next: after } : {}) };
}
