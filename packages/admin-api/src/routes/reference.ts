import { z, type OpenAPIHono } from '@hono/zod-openapi';
import { listCodedTerms } from '@cdl/db';
import { MODS_PROFILE_VERSION, profileJsonSchema } from '@cdl/domain';
import type { AdminEnv } from '../env.js';
import { adminRoute, problemResponses } from '../openapi.js';
import { CodedTerm, CodedTermScheme, Me } from '../schemas.js';

/** `/me`, the MODS profile and the coded-term vocabularies. */
export function registerReferenceRoutes(app: OpenAPIHono<AdminEnv>): void {
  app.openapi(
    adminRoute(null, {
      method: 'get',
      path: '/me',
      tags: ['Session'],
      summary: 'The signed-in user and their role',
      responses: {
        200: { description: 'The caller', content: { 'application/json': { schema: Me } } },
        ...problemResponses(),
      },
    }),
    (c) => {
      const { sub, username, groups, role } = c.get('principal');
      return c.json({ sub, username, groups: [...groups], role }, 200);
    },
  );

  app.openapi(
    adminRoute('viewer', {
      method: 'get',
      path: '/profile',
      tags: ['Reference'],
      summary: 'The MODS profile as JSON Schema (draft 2020-12)',
      responses: {
        200: {
          description: `CU MODS profile ${MODS_PROFILE_VERSION}`,
          content: { 'application/json': { schema: z.record(z.string(), z.unknown()) } },
        },
        ...problemResponses(),
      },
    }),
    (c) => c.json(profileJsonSchema(), 200),
  );

  app.openapi(
    adminRoute('viewer', {
      method: 'get',
      path: '/coded-terms/{scheme}',
      tags: ['Reference'],
      summary: 'The terms of one controlled vocabulary, in display order',
      request: {
        params: z.object({
          scheme: CodedTermScheme.openapi({ param: { name: 'scheme', in: 'path' } }),
        }),
      },
      responses: {
        200: {
          description: 'Current (not deprecated) terms',
          content: { 'application/json': { schema: z.object({ items: z.array(CodedTerm) }) } },
        },
        ...problemResponses('validation'),
      },
    }),
    async (c) => {
      const terms = await listCodedTerms(c.get('db'), c.req.valid('param').scheme);
      return c.json(
        {
          items: terms.map(({ id, code, label, description, deprecated }) => ({
            id,
            code,
            label,
            description,
            deprecated,
          })),
        },
        200,
      );
    },
  );
}
