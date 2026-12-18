import {
  BeginTransactionCommand,
  CommitTransactionCommand,
  ExecuteStatementCommand,
  RDSDataClient,
  RollbackTransactionCommand,
} from '@aws-sdk/client-rds-data';
import { mockClient } from 'aws-sdk-client-mock';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import {
  codedTerms,
  createDataApiDatabase,
  createRdsDataClient,
  dataApiConfigFromEnv,
  facetValues,
  isDatabaseResuming,
  refreshBrowseFacets,
  refreshSearchSuggestions,
  retryWhileResuming,
  searchWorks,
  suggestHeadings,
  works,
} from '../src/index.js';

const config = {
  resourceArn: 'arn:aws:rds:us-east-1:123456789012:cluster:cdl-dev-x-aurora',
  secretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:cdl-dev-x/aurora/admin-AbCdEf',
  database: 'cdl',
};

function resuming(): Error {
  const error = new Error('The database is resuming after being auto-paused.');
  error.name = 'DatabaseResumingException';
  return error;
}

describe('dataApiConfigFromEnv', () => {
  it('reads the cluster, secret and database from the environment', () => {
    expect(
      dataApiConfigFromEnv({
        CDL_DB_CLUSTER_ARN: config.resourceArn,
        CDL_DB_SECRET_ARN: config.secretArn,
        CDL_DB_NAME: 'cdl',
      }),
    ).toEqual(config);
  });

  it('names the missing variable', () => {
    expect(() => dataApiConfigFromEnv({ CDL_DB_CLUSTER_ARN: 'x', CDL_DB_NAME: 'cdl' })).toThrow(
      'Missing environment variable CDL_DB_SECRET_ARN',
    );
  });
});

describe('retryWhileResuming', () => {
  function harness(failures: Error[], options: { timeoutMs?: number } = {}) {
    let clock = 0;
    const waits: number[] = [];
    const next = vi.fn(() => {
      const failure = failures.shift();
      return failure
        ? Promise.reject(failure)
        : Promise.resolve({ output: { $metadata: {} }, response: {} });
    });
    const handler = retryWhileResuming({
      ...options,
      now: () => clock,
      sleep: (ms) => {
        waits.push(ms);
        clock += ms;
        return Promise.resolve();
      },
    })(next, {});
    return { run: () => handler({ input: {} }), next, waits };
  }

  it('retries while the database resumes, backing off exponentially up to 5 s', async () => {
    const { run, next, waits } = harness([resuming(), resuming(), resuming(), resuming()]);
    await expect(run()).resolves.toBeDefined();
    expect(next).toHaveBeenCalledTimes(5);
    expect(waits).toEqual([1000, 2000, 4000, 5000]);
  });

  it('gives up with the resuming error once the timeout would be exceeded', async () => {
    const { run, waits } = harness(Array.from({ length: 20 }, resuming), { timeoutMs: 10_000 });
    await expect(run()).rejects.toThrow(/resuming/);
    expect(waits).toEqual([1000, 2000, 4000]);
  });

  it('passes other errors straight through', async () => {
    const { run, next } = harness([new Error('BadRequestException')]);
    await expect(run()).rejects.toThrow('BadRequestException');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('is registered on clients made by createRdsDataClient', () => {
    expect(createRdsDataClient().middlewareStack.identify()).toContain(
      'cdlRetryWhileResuming - initialize',
    );
    expect(isDatabaseResuming(resuming())).toBe(true);
    expect(isDatabaseResuming(new Error('x'))).toBe(false);
  });
});

describe('Data API driver', () => {
  it('sends statements to the configured cluster, secret and database with typed parameters', async () => {
    const rds = mockClient(RDSDataClient);
    rds.on(ExecuteStatementCommand).resolves({
      records: [
        [{ stringValue: 'http://id.loc.gov/vocabulary/relators/aut' }, { stringValue: 'author' }],
      ],
    });
    const db = createDataApiDatabase(config, {
      client: new RDSDataClient({ region: 'us-east-1' }),
    });

    const rows = await db
      .select({ id: codedTerms.id, label: codedTerms.label })
      .from(codedTerms)
      .where(eq(codedTerms.code, 'aut'));
    expect(rows).toEqual([{ id: 'http://id.loc.gov/vocabulary/relators/aut', label: 'author' }]);

    await db.select().from(works).where(eq(works.id, '0190a5b4-7b6e-7000-8000-000000000000'));
    const calls = rds.commandCalls(ExecuteStatementCommand);
    expect(calls[0]?.args[0].input).toMatchObject({
      ...config,
      parameters: [{ name: '1', value: { stringValue: 'aut' } }],
    });
    expect(calls[1]?.args[0].input.parameters).toEqual([
      {
        name: '1',
        typeHint: 'UUID',
        value: { stringValue: '0190a5b4-7b6e-7000-8000-000000000000' },
      },
    ]);
    rds.restore();
  });

  it('runs transactions with Begin/Commit and rolls back on error', async () => {
    const rds = mockClient(RDSDataClient);
    rds.on(BeginTransactionCommand).resolves({ transactionId: 'tx-1' });
    rds.on(ExecuteStatementCommand).resolves({ records: [] });
    rds.on(CommitTransactionCommand).resolves({});
    rds.on(RollbackTransactionCommand).resolves({});
    const db = createDataApiDatabase(config, {
      client: new RDSDataClient({ region: 'us-east-1' }),
    });

    await db.transaction(async (tx) => {
      await tx.select().from(codedTerms);
    });
    expect(rds.commandCalls(ExecuteStatementCommand)[0]?.args[0].input.transactionId).toBe('tx-1');
    expect(rds.commandCalls(CommitTransactionCommand)[0]?.args[0].input).toMatchObject({
      transactionId: 'tx-1',
      resourceArn: config.resourceArn,
    });

    await expect(
      db.transaction(async () => {
        await Promise.reject(new Error('boom'));
      }),
    ).rejects.toThrow('boom');
    expect(rds.commandCalls(RollbackTransactionCommand)).toHaveLength(1);
    rds.restore();
  });
});

/**
 * The Data API reads every `:name` outside single-quoted literals and comments as a named
 * parameter (`(array[1,2,3])[1:2]` fails with "Cannot find parameter: 2"; `[1 : 2]` does not),
 * which PGlite never sees: the names a statement would bind, `::casts` aside.
 */
export function dataApiPlaceholders(text: string): string[] {
  const bare = text.replace(/'(?:[^']|'')*'|--[^\n]*/g, ' ');
  return [...bare.matchAll(/(?<!:):(\w+)/g)].map((m) => m[1] ?? '');
}

describe('statements sent through the Data API', () => {
  it('finds the placeholders the Data API would bind', () => {
    expect(dataApiPlaceholders('select (a)[1:20], x::text, :1')).toEqual(['20', '1']);
    expect(dataApiPlaceholders("select (a)[1 : 20], 'a:b' -- c:d\n, :2")).toEqual(['2']);
    expect(dataApiPlaceholders("-- it's\nselect (a)[1:20], 'x''y:z'")).toEqual(['20']);
  });

  it('bind only the parameters they pass: search, facet values, suggestions, both refreshes', async () => {
    const rds = mockClient(RDSDataClient);
    rds.on(BeginTransactionCommand).resolves({ transactionId: 'tx-1' });
    rds.on(ExecuteStatementCommand).resolves({ records: [] });
    rds.on(CommitTransactionCommand).resolves({});
    rds.on(RollbackTransactionCommand).resolves({});
    const db = createDataApiDatabase(config, {
      client: new RDSDataClient({ region: 'us-east-1' }),
    });
    const filters = {
      subject: ['Mountains--Colorado'],
      place: ['Pikes Peak (Colo.)'],
      type: ['Image'],
    };
    const calls: [string, () => Promise<unknown>][] = [
      ['refreshSearchSuggestions', () => refreshSearchSuggestions(db)],
      ['refreshBrowseFacets', () => refreshBrowseFacets(db)],
      ['suggestHeadings', () => suggestHeadings(db, 'pikes pe')],
      [
        'facetValues',
        () =>
          facetValues(db, { facet: 'place', q: '"Pike\'s Peak" OR peak', filters, prefix: 'pik' }),
      ],
      [
        'searchWorks',
        () => searchWorks(db, { q: '"Pike\'s Peak" NOT "Wilson Peak"', filters, limit: 24 }),
      ],
    ];
    for (const [name, call] of calls) {
      rds.resetHistory();
      // The empty answers may not satisfy the function; only what it sent is checked.
      await call().catch(() => undefined);
      const sent = rds.commandCalls(ExecuteStatementCommand).map((c) => c.args[0].input);
      expect(sent.length, name).toBeGreaterThan(0);
      for (const input of sent) {
        const bound = new Set((input.parameters ?? []).map((p) => p.name));
        const unbound = dataApiPlaceholders(input.sql ?? '').filter((n) => !bound.has(n));
        expect(unbound, `${name}: ${input.sql ?? ''}`).toEqual([]);
      }
    }
    rds.restore();
  });
});
