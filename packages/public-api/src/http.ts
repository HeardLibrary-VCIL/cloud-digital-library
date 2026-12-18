import type { Context } from 'hono';
import { createHash } from 'node:crypto';
import { HTTPException } from 'hono/http-exception';

/**
 * Caching and cursors of the Public API (ADR 0021). Responses carry `Cache-Control`, which the
 * CloudFront behaviour honours (60 s by default); cursors are opaque, versioned and bound to
 * the search they came from.
 */

/** Search results, work and collection reads, and their 4xx answers: 60 s at the edge. */
export const PUBLIC_MAX_AGE_SECONDS = 60;
export const CACHE_PUBLIC = `public, max-age=${PUBLIC_MAX_AGE_SECONDS}`;
/** A search answered without its image matches (Bedrock unavailable): 10 s, then try again. */
export const CACHE_PUBLIC_SHORT = 'public, max-age=10';
export const NO_STORE = 'no-store';

/** IIIF manifests and collections: 5 minutes at the edge (build plan §6.1). */
export const IIIF_MAX_AGE_SECONDS = 300;
export const CACHE_IIIF = `public, max-age=${IIIF_MAX_AGE_SECONDS}`;

/** A host name with an optional port; anything else in X-Forwarded-Host is ignored. */
const HOST =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/i;

/**
 * The public origin a request came through, for absolute IIIF ids (ADR 0022). Behind
 * CloudFront the viewer-request function sets X-Forwarded-Host to the viewer's Host (the
 * distribution's domain), overwriting anything the viewer sent; a direct call to the HTTP API
 * gets its own host. Always https: CloudFront redirects plain HTTP, API Gateway has no HTTP.
 */
export function publicOrigin(c: Context): string {
  const forwarded = c.req.header('x-forwarded-host')?.split(',')[0]?.trim();
  const host =
    forwarded !== undefined && forwarded.length <= 260 && HOST.test(forwarded)
      ? forwarded
      : new URL(c.req.url).host;
  return `https://${host.toLowerCase()}`;
}

function invalidCursor(detail = 'The cursor is invalid; start again without one.') {
  return new HTTPException(400, { message: detail });
}

/** A short digest of what a cursor belongs to, e.g. the normalized search request. */
export function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url').slice(0, 16);
}

interface CursorPayload {
  /** Format version. */
  readonly v: 1;
  /** Fingerprint of the request the cursor continues. */
  readonly f: string;
  /** Keyset position: the last item's sort key and id. */
  readonly k: string;
  readonly i: string;
}

export function encodeCursor(scope: string, key: string, id: string): string {
  const payload: CursorPayload = { v: 1, f: scope, k: key, i: id };
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The position a cursor names; 400 when it is forged or belongs to another request. */
export function decodeCursor(
  cursor: string | undefined,
  scope: string,
): { readonly key: string; readonly id: string } | undefined {
  if (cursor === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw invalidCursor();
  }
  if (typeof parsed !== 'object' || parsed === null) throw invalidCursor();
  const payload = parsed as Partial<CursorPayload>;
  if (
    payload.v !== 1 ||
    typeof payload.k !== 'string' ||
    payload.k.length > 1000 ||
    typeof payload.i !== 'string' ||
    !UUID.test(payload.i)
  ) {
    throw invalidCursor();
  }
  if (payload.f !== scope) {
    throw invalidCursor('The cursor belongs to a different request; start again without one.');
  }
  return { key: payload.k, id: payload.i };
}
