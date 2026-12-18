import type { z, OpenAPIHono } from '@hono/zod-openapi';
import {
  addCollectionMembersPage,
  removeCollectionMembersPage,
  runBulkPages,
  setWorksPublishedPage,
  type BulkOutcome,
  type BulkPage,
  type BulkSelection as BulkSelectionInput,
} from '@cdl/db';
import type { AdminEnv } from '../env.js';
import { decodeIdCursor, encodeCursor } from '../http.js';
import { adminRoute, problemResponses } from '../openapi.js';
import { BulkResult, BulkSelection, IdParam } from '../schemas.js';

/**
 * Bulk publication and collection membership (ADR 0044): one request publishes, unpublishes,
 * adds or removes up to `MAX_BULK_WORK_IDS` named works or every work of a batch, a
 * `BULK_PAGE_SIZE` page per transaction, until the selection is done or `BULK_TIME_BUDGET_MS`
 * has passed; the response's `nextCursor` continues it. Replays change nothing already changed.
 */

/**
 * No page starts after this many milliseconds: a page takes well under a second, and the
 * function has 29 s (API Gateway gives up after 30).
 */
export const BULK_TIME_BUDGET_MS = 15_000;

type Body = z.infer<typeof BulkSelection>;

function selectionOf(body: Body): BulkSelectionInput {
  return 'workIds' in body ? { workIds: body.workIds } : { batchId: body.batchId };
}

async function run(
  body: Body,
  page: (selection: BulkSelectionInput, after: string | undefined) => Promise<BulkPage>,
): Promise<z.infer<typeof BulkResult>> {
  const selection = selectionOf(body);
  const outcome: BulkOutcome = await runBulkPages((after) => page(selection, after), {
    after: decodeIdCursor(body.cursor),
    budgetMs: BULK_TIME_BUDGET_MS,
  });
  return {
    matched: outcome.matched,
    changed: outcome.changed,
    missing: [...outcome.missing],
    nextCursor: outcome.next !== undefined ? encodeCursor(outcome.next) : null,
  };
}

const RESULT = {
  200: {
    description:
      'What this request did; `nextCursor` is set when the selection goes on (send it back)',
    content: { 'application/json': { schema: BulkResult } },
  },
} as const;

const BODY = {
  body: { required: true, content: { 'application/json': { schema: BulkSelection } } },
} as const;

export function registerBulkRoutes(app: OpenAPIHono<AdminEnv>): void {
  for (const published of [true, false]) {
    const verb = published ? 'publish' : 'unpublish';
    app.openapi(
      adminRoute('editor', {
        method: 'post',
        path: `/works/${verb}`,
        tags: ['Works'],
        summary: published
          ? 'Publish many works: named ones or a batch’s (paged; resume with the cursor)'
          : 'Unpublish many works: named ones or a batch’s (paged; resume with the cursor)',
        description:
          'Sets `published` on every selected work not already so: a new version (no If-Match: ' +
          'an edit based on an earlier read then fails with 412), a revision, its search ' +
          'document and a `work.changed` event, as `PATCH /works/{id}` gives one work.',
        request: BODY,
        responses: {
          ...RESULT,
          ...problemResponses('validation', 'bad-request', 'not-found', 'payload-too-large'),
        },
      }),
      async (c) => {
        const body = c.req.valid('json');
        const actor = c.get('principal');
        return c.json(
          await run(body, (selection, after) =>
            setWorksPublishedPage(c.get('db'), { selection, after, actor, published }),
          ),
          200,
        );
      },
    );
  }

  for (const adding of [true, false]) {
    const verb = adding ? 'add-works' : 'remove-works';
    app.openapi(
      adminRoute('editor', {
        method: 'post',
        path: `/collections/{id}/${verb}`,
        tags: ['Collections'],
        summary: adding
          ? 'Add many works to a collection: named ones or a batch’s (paged; resume with the cursor)'
          : 'Remove many works from a collection: named ones or a batch’s (paged; resume with the cursor)',
        description: adding
          ? 'Works already members keep their place; the others follow the last member, in ' +
            'work id order (for a batch, the order it created them). Each added work gets its ' +
            'search document rebuilt and a `collection.changed member-added` event.'
          : 'Works that are not members are left alone. Each removed work gets its search ' +
            'document rebuilt and a `collection.changed member-removed` event.',
        request: { params: IdParam, ...BODY },
        responses: {
          ...RESULT,
          ...problemResponses('validation', 'bad-request', 'not-found', 'payload-too-large'),
        },
      }),
      async (c) => {
        const { id } = c.req.valid('param');
        const body = c.req.valid('json');
        const actor = c.get('principal');
        const page = adding ? addCollectionMembersPage : removeCollectionMembersPage;
        return c.json(
          await run(body, (selection, after) =>
            page(c.get('db'), { collectionId: id, selection, after, actor }),
          ),
          200,
        );
      },
    );
  }
}
