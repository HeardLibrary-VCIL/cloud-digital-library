import type { OpenAPIHono } from '@hono/zod-openapi';
import {
  getIiifCollectionSource,
  getIiifManifestSource,
  listIiifCollectionMembers,
  MAX_IIIF_MEMBER_PAGE,
  NotFoundError,
  type IiifCollectionMember,
  type MemberPosition,
} from '@cdl/db';
import type { PublicEnv } from '../env.js';
import { CACHE_IIIF, publicOrigin } from '../http.js';
import { buildCollection, buildManifest } from '../iiif/build.js';
import { Collection, Manifest, PRESENTATION_CONTENT_TYPE } from '../iiif/schemas.js';
import { CACHE_CONTROL_HEADER, problemResponses, publicRoute } from '../openapi.js';
import { IdParam } from '../schemas.js';

/**
 * IIIF Presentation 3 (build plan §6.6; ADR 0022): a manifest per public work with images and
 * a collection per public collection, both cached 5 minutes at the edge.
 */

/** Most members one IIIF collection lists; larger collections are cut off (ADR 0022). */
export const MAX_IIIF_COLLECTION_ITEMS = 10_000;

/** The JSON-LD media type IIIF asks for; documented without its `profile` parameter. */
const IIIF_MEDIA_TYPE = 'application/ld+json';

/** Headers of every manifest and collection; Hono keeps a given Content-Type on `c.json`. */
const PRESENTATION_HEADERS = {
  'Content-Type': PRESENTATION_CONTENT_TYPE,
  'Cache-Control': CACHE_IIIF,
};

export function registerIiifRoutes(app: OpenAPIHono<PublicEnv>): void {
  app.openapi(
    publicRoute({
      method: 'get',
      path: '/iiif/manifests/{id}',
      tags: ['IIIF'],
      summary: 'IIIF Presentation 3 manifest of a public work',
      description:
        'One canvas per access image in rank order, each painted by its IIIF Image API 3.0 ' +
        'service, with thumbnails, `behavior`, `rights` and the MODS record as `metadata`. ' +
        'Ids are absolute on the host the request came through. Works that are not public, ' +
        'and public works without images yet, answer 404.',
      request: { params: IdParam },
      responses: {
        200: {
          description: `The manifest (\`${PRESENTATION_CONTENT_TYPE}\`)`,
          headers: CACHE_CONTROL_HEADER,
          content: { [IIIF_MEDIA_TYPE]: { schema: Manifest } },
        },
        ...problemResponses('validation', 'not-found'),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const source = await getIiifManifestSource(c.get('db'), id);
      if (!source) throw new NotFoundError('public work with images', id);
      return c.json(buildManifest(publicOrigin(c), source), 200, PRESENTATION_HEADERS);
    },
  );

  app.openapi(
    publicRoute({
      method: 'get',
      path: '/iiif/collections/{id}',
      tags: ['IIIF'],
      summary: 'IIIF Presentation 3 collection of a published, public collection',
      description:
        `Its public works that have images, as manifest references in collection order (at ` +
        `most ${MAX_IIIF_COLLECTION_ITEMS.toLocaleString('en')}).`,
      request: { params: IdParam },
      responses: {
        200: {
          description: `The collection (\`${PRESENTATION_CONTENT_TYPE}\`)`,
          headers: CACHE_CONTROL_HEADER,
          content: { [IIIF_MEDIA_TYPE]: { schema: Collection } },
        },
        ...problemResponses('validation', 'not-found'),
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      const db = c.get('db');
      const source = await getIiifCollectionSource(db, id);
      if (!source) throw new NotFoundError('public collection', id);
      const members: IiifCollectionMember[] = [];
      let after: MemberPosition | undefined;
      for (;;) {
        const page = await listIiifCollectionMembers(db, id, {
          after,
          limit: Math.min(MAX_IIIF_MEMBER_PAGE, MAX_IIIF_COLLECTION_ITEMS - members.length),
        });
        members.push(...page.items);
        const last = page.items.at(-1);
        if (!page.hasMore || last === undefined || members.length >= MAX_IIIF_COLLECTION_ITEMS) {
          break;
        }
        after = { position: last.position, id: last.id };
      }
      return c.json(buildCollection(publicOrigin(c), source, members), 200, PRESENTATION_HEADERS);
    },
  );
}
