import { useMutation, useQueryClient } from '@tanstack/react-query';
import { unwrap, type Schemas } from './client.js';
import { jobKeys } from './job-queries.js';
import { keys, useApi } from './queries.js';

/**
 * Bulk publication and collection membership (ADR 0044): one mutation sends the request again
 * with each `nextCursor` until the selection is done, so a batch of any size is one action.
 */

export type BulkSelection = { workIds: string[] } | { batchId: string };
export type BulkResult = Schemas['BulkResult'];

export type BulkAction =
  | { readonly kind: 'publish' | 'unpublish' }
  | { readonly kind: 'add' | 'remove'; readonly collectionId: string };

export interface BulkTotals {
  readonly matched: number;
  readonly changed: number;
  readonly missing: number;
}

/** Requests one bulk action follows: at most this many (a selection of 1,000,000 works). */
const MAX_REQUESTS = 200;

export function useBulkWorks() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      readonly action: BulkAction;
      readonly selection: BulkSelection;
    }): Promise<BulkTotals> => {
      const { action, selection } = input;
      const send = async (step: BulkAction, body: BulkSelection & { cursor?: string }) => {
        switch (step.kind) {
          case 'publish':
            return api.POST('/works/publish', { body });
          case 'unpublish':
            return api.POST('/works/unpublish', { body });
          case 'add':
            return api.POST('/collections/{id}/add-works', {
              params: { path: { id: step.collectionId } },
              body,
            });
          case 'remove':
            return api.POST('/collections/{id}/remove-works', {
              params: { path: { id: step.collectionId } },
              body,
            });
        }
      };
      const totals = { matched: 0, changed: 0, missing: 0 };
      let cursor: string | undefined;
      for (let request = 0; request < MAX_REQUESTS; request += 1) {
        const body = { ...selection, ...(cursor !== undefined ? { cursor } : {}) };
        const { data } = unwrap(await send(action, body));
        totals.matched += data.matched;
        totals.changed += data.changed;
        totals.missing += data.missing.length;
        if (data.nextCursor === null) return totals;
        cursor = data.nextCursor;
      }
      return totals;
    },
    onSuccess: async (_totals, input) => {
      await queryClient.invalidateQueries({ queryKey: keys.works });
      if (input.action.kind === 'add' || input.action.kind === 'remove') {
        await queryClient.invalidateQueries({ queryKey: keys.collections });
      }
      if ('batchId' in input.selection) {
        await queryClient.invalidateQueries({ queryKey: jobKeys.batch(input.selection.batchId) });
      }
    },
  });
}

/** "Published 12 works (3 already were)." and the like. */
export function describeBulk(action: BulkAction['kind'], totals: BulkTotals, title?: string) {
  const works = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'work' : 'works'}`;
  const verb = {
    publish: 'Published',
    unpublish: 'Unpublished',
    add: `Added to ${title ?? 'the collection'}:`,
    remove: `Removed from ${title ?? 'the collection'}:`,
  }[action];
  const already = totals.matched - totals.changed;
  const rest = [
    already > 0 ? `${works(already)} already ${already === 1 ? 'was' : 'were'}` : '',
    totals.missing > 0 ? `${works(totals.missing)} no longer exist` : '',
  ].filter((part) => part !== '');
  return `${verb} ${works(totals.changed)}${rest.length > 0 ? ` (${rest.join('; ')})` : ''}.`;
}
