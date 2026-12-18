import {
  RDSDataClient,
  type RDSDataClientConfig,
  type ServiceInputTypes,
  type ServiceOutputTypes,
} from '@aws-sdk/client-rds-data';
import type {
  InitializeHandlerArguments,
  InitializeMiddleware,
  MetadataBearer,
} from '@smithy/types';
import { drizzle } from 'drizzle-orm/aws-data-api/pg';
import type { ExtractTablesWithRelations } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT, PgTransaction } from 'drizzle-orm/pg-core';
import * as schema from './schema.js';

export type Schema = typeof schema;

/**
 * A drizzle database over either driver: the RDS Data API in Lambda, PGlite in tests. Repository
 * functions take this type, so the same code runs against both.
 */
export type Database = PgDatabase<PgQueryResultHKT, Schema>;
export type Transaction = PgTransaction<
  PgQueryResultHKT,
  Schema,
  ExtractTablesWithRelations<Schema>
>;
/** Either a database or an open transaction on it. */
export type Executor = Database | Transaction;

/** Rows of a raw `db.execute()` result; both drivers return `{ rows }`. */
export function rowsOf<T>(result: unknown): T[] {
  return (result as { rows: T[] }).rows;
}

/** Environment variables the Data stack gives every function with Data API access. */
export const DATA_API_ENV = {
  clusterArn: 'CDL_DB_CLUSTER_ARN',
  secretArn: 'CDL_DB_SECRET_ARN',
  database: 'CDL_DB_NAME',
} as const;

export interface DataApiConfig {
  readonly resourceArn: string;
  readonly secretArn: string;
  readonly database: string;
}

export function dataApiConfigFromEnv(env: NodeJS.ProcessEnv = process.env): DataApiConfig {
  const read = (name: string): string => {
    const value = env[name];
    if (value === undefined || value === '')
      throw new Error(`Missing environment variable ${name}`);
    return value;
  };
  return {
    resourceArn: read(DATA_API_ENV.clusterArn),
    secretArn: read(DATA_API_ENV.secretArn),
    database: read(DATA_API_ENV.database),
  };
}

/**
 * True for the Data API error returned while an auto-paused Aurora Serverless v2 writer resumes
 * (about 15 s, 30 s+ after a day paused). The statement was not run, so retrying is safe.
 */
export function isDatabaseResuming(error: unknown): boolean {
  return error instanceof Error && error.name === 'DatabaseResumingException';
}

export interface ResumeRetryOptions {
  /** Give up once the next wait would end later than this many ms after the first attempt. */
  readonly timeoutMs?: number;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * SDK middleware that retries any Data API command failing with DatabaseResumingException,
 * with exponential backoff, until `timeoutMs`. Other errors go straight to the caller (the SDK's
 * own retry strategy still handles throttling and transient network errors).
 */
export function retryWhileResuming<Input extends object, Output extends MetadataBearer>(
  options: ResumeRetryOptions = {},
): InitializeMiddleware<Input, Output> {
  const {
    timeoutMs = 45_000,
    initialDelayMs = 1_000,
    maxDelayMs = 5_000,
    sleep: wait = sleep,
    now = Date.now,
  } = options;
  return (next) => async (args: InitializeHandlerArguments<Input>) => {
    const deadline = now() + timeoutMs;
    let delay = initialDelayMs;
    for (;;) {
      try {
        return await next(args);
      } catch (error) {
        if (!isDatabaseResuming(error) || now() + delay > deadline) throw error;
        await wait(delay);
        delay = Math.min(delay * 2, maxDelayMs);
      }
    }
  };
}

export interface RdsDataClientOptions extends ResumeRetryOptions {
  /** SDK client configuration (region, credentials); the Lambda environment's by default. */
  readonly clientConfig?: RDSDataClientConfig;
}

export function createRdsDataClient(options: RdsDataClientOptions = {}): RDSDataClient {
  const client = new RDSDataClient(options.clientConfig ?? {});
  client.middlewareStack.add(retryWhileResuming<ServiceInputTypes, ServiceOutputTypes>(options), {
    step: 'initialize',
    name: 'cdlRetryWhileResuming',
  });
  return client;
}

export interface DataApiDatabaseOptions extends RdsDataClientOptions {
  /** Use this client instead of creating one (tests). */
  readonly client?: RDSDataClient;
}

/**
 * The production driver. Data API caveats (ADR 0017): no array parameters (bind arrays as
 * literals or JSON), 1 MiB per response (paginate), writer only, and timestamps without a time
 * zone in results (run with TZ=UTC, as Lambda does).
 */
export function createDataApiDatabase(
  config: DataApiConfig,
  options: DataApiDatabaseOptions = {},
): Database {
  const client = options.client ?? createRdsDataClient(options);
  return drizzle(client, { ...config, schema });
}
