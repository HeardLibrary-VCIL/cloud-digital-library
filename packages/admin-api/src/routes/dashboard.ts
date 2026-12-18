import { z, type OpenAPIHono } from '@hono/zod-openapi';
import { getDashboard } from '@cdl/db';
import type { AdminEnv } from '../env.js';
import { adminRoute, problemResponses } from '../openapi.js';
import { BatchStatus, Visibility } from '../schemas.js';

const Id = z.uuid();
const Count = z.int().min(0);
const Timestamp = z.iso.datetime();

const DashboardWork = z
  .object({
    id: Id,
    accessionNumber: z.string(),
    title: z.string().nullable(),
    visibility: Visibility,
    published: z.boolean(),
    version: z.int().min(1),
    updatedAt: Timestamp,
    thumbnailFileSetId: Id.nullable().openapi({
      description: 'A file set with an image pyramid, for `/iiif/3/{id}/…` thumbnails.',
    }),
  })
  .openapi('DashboardWork');

const DashboardCollection = z
  .object({
    id: Id,
    slug: z.string(),
    title: z.string(),
    published: z.boolean(),
    workCount: Count,
    updatedAt: Timestamp,
    thumbnailFileSetId: Id.nullable(),
  })
  .openapi('DashboardCollection');

const DashboardBatch = z
  .object({
    id: Id,
    label: z.string().nullable(),
    status: BatchStatus,
    rowCount: Count,
    errorCount: Count,
    updatedAt: Timestamp,
  })
  .openapi('DashboardBatch');

export const Dashboard = z
  .object({
    works: z.object({
      total: Count,
      published: Count,
      public: Count,
      institution: Count,
      private: Count,
    }),
    collections: z.object({ total: Count, published: Count }),
    fileSets: z.object({ total: Count, withImage: Count }),
    attention: z.object({
      batches: z.array(DashboardBatch).openapi({
        description: 'Invalid, valid (awaiting approval), completed with errors or failed.',
      }),
      unpublishedCollections: z.array(DashboardCollection),
      unpublishedWorks: z.array(DashboardWork),
    }),
    recentWorks: z.array(DashboardWork),
    recentCollections: z.array(DashboardCollection),
  })
  .openapi('Dashboard');

/** `/dashboard`: what the staff home page shows, in one request. */
export function registerDashboardRoutes(app: OpenAPIHono<AdminEnv>): void {
  app.openapi(
    adminRoute('viewer', {
      method: 'get',
      path: '/dashboard',
      tags: ['Session'],
      summary:
        'Catalogue counts, what needs attention and the latest changes (five of each, newest first)',
      responses: {
        200: {
          description: 'The home page summary',
          content: { 'application/json': { schema: Dashboard } },
        },
        ...problemResponses(),
      },
    }),
    async (c) => c.json(await getDashboard(c.get('db')), 200),
  );
}
