import { HTTPException } from 'hono/http-exception';

/**
 * HTTP conventions shared by the routes (build plan §6.6): strong ETags carrying the row
 * version, mandatory If-Match on PATCH and DELETE (428 without, 412 when stale), and opaque
 * keyset cursors.
 */

export function etag(version: number): string {
  return `"${version}"`;
}

/** Thrown for a missing If-Match; the error handler answers 428. */
export class PreconditionRequiredError extends Error {
  override readonly name = 'PreconditionRequiredError';
}

/**
 * The version an If-Match header names. Weak or unparseable tags never match a strong ETag
 * (RFC 9110 §13.1.1), so they yield `-1`, which no row has: the write then fails with 412.
 */
export function versionFromIfMatch(header: string | undefined): number {
  if (header === undefined || header.trim() === '') {
    throw new PreconditionRequiredError('Send If-Match with the ETag of the version you edited.');
  }
  const match = /^"([1-9][0-9]{0,9})"$/.exec(header.trim());
  return match?.[1] !== undefined ? Number(match[1]) : -1;
}

interface CursorPayload {
  /** Keyset position: the last id of the previous page, or the version to continue below. */
  readonly k: string | number;
}

export function encodeCursor(position: string | number): string {
  return Buffer.from(JSON.stringify({ k: position } satisfies CursorPayload)).toString('base64url');
}

function invalidCursor(): HTTPException {
  return new HTTPException(400, { message: 'The cursor is invalid; start again without one.' });
}

export function decodeIdCursor(cursor: string | undefined): string | undefined {
  if (cursor === undefined) return undefined;
  const k = parseCursor(cursor);
  if (
    typeof k !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(k)
  ) {
    throw invalidCursor();
  }
  return k;
}

export function decodeVersionCursor(cursor: string | undefined): number | undefined {
  if (cursor === undefined) return undefined;
  const k = parseCursor(cursor);
  if (typeof k !== 'number' || !Number.isInteger(k) || k < 1) throw invalidCursor();
  return k;
}

function parseCursor(cursor: string): unknown {
  try {
    const payload = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    return typeof payload === 'object' && payload !== null && 'k' in payload
      ? payload.k
      : undefined;
  } catch {
    throw invalidCursor();
  }
}
