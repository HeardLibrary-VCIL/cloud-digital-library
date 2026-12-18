import {
  CloudFormationClient,
  DescribeStackResourcesCommand,
} from '@aws-sdk/client-cloudformation';
import { CloudWatchLogsClient, paginateFilterLogEvents } from '@aws-sdk/client-cloudwatch-logs';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { DescribeDBClustersCommand, RDSClient } from '@aws-sdk/client-rds';
import {
  CODED_TERM_SEEDS,
  createDataApiDatabase,
  listCodedTerms,
  MIGRATIONS_FOLDER,
  rowsOf,
  type Database,
  type MigrationReport,
} from '@cdl/db';
import { sql } from 'drizzle-orm';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { beforeAll, describe, expect, it } from 'vitest';
import { stackName, stageKind } from '../../infra/lib/stages.js';
import { awsClientConfig, stackOutputs, stageUnderTest } from './support/stage.js';

/**
 * Slice S1 against a deployed stage: the Aurora cluster is configured as planned, the migrator
 * Trigger ran every migration and loaded the coded terms, the Data API driver works for real,
 * and pgvector is installed for the content embeddings (migration 0011, ADR 0040). Read-only
 * apart from re-invoking the (idempotent) migrator.
 */

const stage = stageUnderTest();
let outputs: Record<string, string>;
let db: Database;

function required(key: string): string {
  const value = outputs[key];
  if (value === undefined || value === '') throw new Error(`Missing stack output ${key}`);
  return value;
}

beforeAll(async () => {
  outputs = await stackOutputs(stage, 'Data');
  db = createDataApiDatabase(
    {
      resourceArn: required('ClusterArn'),
      secretArn: required('SecretArn'),
      database: required('DatabaseName'),
    },
    { timeoutMs: 100_000, clientConfig: awsClientConfig },
  );
  // Wake the writer once (it may be auto-paused) so the tests below measure behaviour, not resume.
  await db.execute(sql`select 1`);
});

describe('Aurora cluster', () => {
  it('is PostgreSQL 17 Serverless v2 at min 0 ACU with auto-pause, Data API and encryption', async () => {
    const rds = new RDSClient(awsClientConfig);
    const { DBClusters } = await rds.send(
      new DescribeDBClustersCommand({
        DBClusterIdentifier: required('ClusterIdentifier'),
      }),
    );
    const cluster = DBClusters?.[0];
    expect(cluster).toMatchObject({
      Engine: 'aurora-postgresql',
      EngineVersion: expect.stringMatching(/^17\./) as unknown,
      HttpEndpointEnabled: true,
      StorageEncrypted: true,
      IAMDatabaseAuthenticationEnabled: false,
      ServerlessV2ScalingConfiguration: expect.objectContaining({
        MinCapacity: 0,
        SecondsUntilAutoPause: stageKind(stage) === 'demo' ? 3600 : 600,
      }) as unknown,
    });
    expect(cluster?.DBClusterMembers).toEqual([expect.objectContaining({ IsClusterWriter: true })]);
    expect(cluster?.TagList).toEqual(
      expect.arrayContaining([
        { Key: 'Project', Value: 'cdl' },
        { Key: 'Stage', Value: stage },
      ]),
    );
  });
});

describe('migrator', () => {
  it('ran as the deployment Trigger', async () => {
    const cloudformation = new CloudFormationClient(awsClientConfig);
    const { StackResources } = await cloudformation.send(
      new DescribeStackResourcesCommand({
        StackName: stackName({ name: stage }, 'Data'),
        LogicalResourceId: 'MigrateOnDeploy',
      }),
    );
    expect(StackResources?.[0]?.ResourceStatus).toMatch(/^(CREATE|UPDATE)_COMPLETE$/);

    // FilterLogEvents may return empty pages with a nextToken: read every page.
    let applied = 0;
    for await (const page of paginateFilterLogEvents(
      { client: new CloudWatchLogsClient(awsClientConfig) },
      {
        logGroupName: `/cdl-${stage}/lambda/migrator`,
        filterPattern: '"Migrations and seeds applied"',
      },
    )) {
      applied += page.events?.length ?? 0;
    }
    expect(applied).toBeGreaterThan(0);
  });

  it('recorded every migration in the package, with matching hashes', async () => {
    const expected = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER }).map((m) => ({
      hash: m.hash,
      created_at: m.folderMillis,
    }));
    const result = await db.execute(
      sql`select hash, created_at from drizzle.__drizzle_migrations order by created_at`,
    );
    expect(rowsOf<{ hash: string; created_at: number }>(result)).toEqual(expected);
  });

  it('created the schema, including the UUIDv7 default', async () => {
    const tables = await db.execute(
      sql`select table_name from information_schema.tables where table_schema = 'public' order by 1`,
    );
    expect(rowsOf<{ table_name: string }>(tables).map((row) => row.table_name)).toEqual([
      'coded_terms',
      'collection_works',
      'collections',
      'content_embeddings',
      'exports',
      'file_set_derivatives',
      'file_set_steps',
      'file_sets',
      'ingest_batches',
      'ingest_rows',
      'metadata_import_rows',
      'metadata_imports',
      'outbox',
      'page_texts',
      'work_documents',
      'work_revisions',
      'works',
    ]);
    const id = rowsOf<{ id: string }>(
      await db.execute(sql`select uuid_generate_v7()::text as id`),
    )[0]?.id;
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('loaded the coded terms, readable through the repository over the Data API', async () => {
    for (const seed of CODED_TERM_SEEDS) {
      const terms = await listCodedTerms(db, seed.scheme);
      expect(
        terms.map((term) => term.id),
        seed.scheme,
      ).toEqual(seed.terms.map((term) => term.id));
    }
    const [inCopyright] = await listCodedTerms(db, 'rights_statement');
    expect(inCopyright).toMatchObject({ code: 'InC', label: 'In Copyright', deprecated: false });
    expect(inCopyright?.updatedAt).toBeInstanceOf(Date);
  });

  it('is idempotent: invoking it again applies and writes nothing', async () => {
    const lambda = new LambdaClient(awsClientConfig);
    const response = await lambda.send(
      new InvokeCommand({ FunctionName: required('MigratorFunctionName') }),
    );
    expect(response.FunctionError).toBeUndefined();
    const report = JSON.parse(new TextDecoder().decode(response.Payload)) as MigrationReport;
    expect(report.migrations.applied).toBe(0);
    for (const [scheme, result] of Object.entries(report.codedTerms)) {
      expect(result, scheme).toMatchObject({ inserted: 0, updated: 0, deprecated: 0 });
    }
  });
});

describe('pgvector (content embeddings, ADR 0040)', () => {
  it('is installed at 0.8 or later, for halfvec and iterative index scans', async () => {
    const result = await db.execute(
      sql`select extversion from pg_extension where extname = 'vector'`,
    );
    const version = rowsOf<{ extversion: string }>(result)[0]?.extversion ?? '';
    expect(version).toMatch(/^\d+\.\d+/);
    const [major = 0, minor = 0] = version.split('.').map(Number);
    expect(major > 0 || minor >= 8).toBe(true);
  });

  it('computes halfvec distances and has the image index and search function', async () => {
    const rows = rowsOf<{ distance: number }>(
      await db.execute(sql`select '[1,2,3]'::halfvec <-> '[1,2,4]'::halfvec as distance`),
    );
    expect(rows[0]?.distance).toBe(1);
    const indexes = await db.execute(
      sql`select indexname from pg_indexes where indexname like 'content_embeddings_image_nova_mme_%_hnsw' order by 1`,
    );
    expect(rowsOf<{ indexname: string }>(indexes).map((row) => row.indexname)).toEqual([
      'content_embeddings_image_nova_mme_1024_hnsw',
      'content_embeddings_image_nova_mme_3072_hnsw',
    ]);
    const matches = await db.execute(
      sql`select proname from pg_proc where proname like 'nearest_public_image_matches%' order by 1`,
    );
    expect(rowsOf<{ proname: string }>(matches).map((row) => row.proname)).toEqual([
      'nearest_public_image_matches',
      'nearest_public_image_matches_3072',
    ]);
    const fn = await db.execute(sql`select 1 from pg_proc where proname = 'nearest_public_images'`);
    expect(rowsOf(fn)).toHaveLength(1);
  });
});
