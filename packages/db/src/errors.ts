/**
 * Repository errors. Write functions throw these for the outcomes callers handle (the Admin API
 * maps them to 404, 409, 412 and 422); anything else is a bug or an infrastructure failure.
 */

export class NotFoundError extends Error {
  override readonly name = 'NotFoundError';
  constructor(
    readonly entity: string,
    readonly id: string,
  ) {
    super(`${entity} ${id} does not exist`);
  }
}

/** The caller's `If-Match` version is not the current one (optimistic concurrency). */
export class PreconditionFailedError extends Error {
  override readonly name = 'PreconditionFailedError';
  constructor(
    readonly entity: string,
    readonly id: string,
    readonly expectedVersion: number,
    readonly currentVersion: number,
  ) {
    super(`${entity} ${id} is at version ${currentVersion}, not ${expectedVersion}`);
  }
}

/** A unique constraint rejected the write, e.g. a duplicate accession number or slug. */
export class ConflictError extends Error {
  override readonly name = 'ConflictError';
  constructor(
    readonly constraint: string,
    message: string,
  ) {
    super(message);
  }
}

/** The resource's status does not allow the request (e.g. approving a batch that is invalid). */
export class InvalidStateError extends Error {
  override readonly name = 'InvalidStateError';
  constructor(
    readonly entity: string,
    readonly id: string,
    readonly status: string,
    reason: string,
  ) {
    super(`${entity} ${id} is ${status} and ${reason}`);
  }
}

/** A foreign key rejected the write: the referenced row does not exist. */
export class InvalidReferenceError extends Error {
  override readonly name = 'InvalidReferenceError';
  constructor(
    readonly constraint: string,
    message: string,
  ) {
    super(message);
  }
}

export interface PostgresErrorInfo {
  /** SQLSTATE, e.g. `23505` (unique_violation). */
  readonly code: string;
  readonly constraint?: string;
}

/**
 * The PostgreSQL error behind `error`, whichever driver raised it: PGlite and node-postgres set
 * `code` and `constraint`; the Data API only puts them in the message
 * (`... violates unique constraint "x" ...; SQLState: 23505`). Drizzle wraps both in a
 * `DrizzleQueryError` whose `cause` is the driver error, so the cause chain is searched.
 */
export function postgresErrorOf(error: unknown): PostgresErrorInfo | undefined {
  for (let current = error, depth = 0; current instanceof Error && depth < 5; depth += 1) {
    const { code, constraint } = current as { code?: unknown; constraint?: unknown };
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      return typeof constraint === 'string' ? { code, constraint } : { code };
    }
    const state = /SQLState: ([0-9A-Z]{5})/.exec(current.message)?.[1];
    if (state !== undefined) {
      const named = /constraint "([^"]+)"/.exec(current.message)?.[1];
      return named !== undefined ? { code: state, constraint: named } : { code: state };
    }
    current = current.cause;
  }
  return undefined;
}

export const UNIQUE_VIOLATION = '23505';
export const FOREIGN_KEY_VIOLATION = '23503';
