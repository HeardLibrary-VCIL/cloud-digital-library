import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import * as layout from '../../packages/events/src/layout.js';
import {
  BROWSE_FACETS_WINDOW_SECONDS,
  CASCADE_FIELDS,
  EVENT_SOURCE,
  EVENTS_ENV,
  NOVA_MME,
  OUTBOX_METRICS,
  outboxRelayFunctionName,
  PUBLIC_API_BASE_PATH,
} from '../lib/constructs/outbox-events.js';
import { IIIF_PRESENTATION_PATH, PUBLIC_API_PATH } from '../lib/stacks/edge-stack.js';
import { resourcesOf, synthStage, type CfnResourceJson } from './helpers.js';

/**
 * S11a outbox relay, S14a content embedder and S11b collection cascade and CloudFront
 * invalidator (ADRs 0039, 0040, 0042) in the Api, Ingest and Edge stacks.
 */

interface Statement {
  Sid?: string;
  Action: string | string[];
  Resource: unknown;
  Condition?: unknown;
}

const synthesized = synthStage('dev-x');
const api = synthesized.templates.api;
const apiResources = resourcesOf(api);
const edge = synthesized.templates.edge;
const edgeResources = resourcesOf(edge);
const ingestResources = resourcesOf(synthesized.templates.ingest);

function functionNamed(resources: [string, CfnResourceJson][], name: string) {
  const found = resources.find(
    ([, r]) => r.Type === 'AWS::Lambda::Function' && r.Properties?.['FunctionName'] === name,
  );
  if (found === undefined) throw new Error(`no function ${name}`);
  return found;
}

function statementsOf(resources: [string, CfnResourceJson][], name: string): Statement[] {
  const [, fn] = functionNamed(resources, name);
  const role = (fn.Properties?.['Role'] as { 'Fn::GetAtt': [string] })['Fn::GetAtt'][0];
  const policy = resources.find(
    ([, r]) =>
      r.Type === 'AWS::IAM::Policy' &&
      JSON.stringify(r.Properties?.['Roles']) === JSON.stringify([{ Ref: role }]),
  );
  return (policy?.[1].Properties?.['PolicyDocument'] as { Statement: Statement[] }).Statement;
}

const actionsOf = (statements: Statement[]) =>
  statements.flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action])).sort();

const DATA_API = [
  'rds-data:BatchExecuteStatement',
  'rds-data:BeginTransaction',
  'rds-data:CommitTransaction',
  'rds-data:ExecuteStatement',
  'rds-data:RollbackTransaction',
  'secretsmanager:DescribeSecret',
  'secretsmanager:GetSecretValue',
];
const XRAY = ['xray:PutTelemetryRecords', 'xray:PutTraceSegments'];
const RELAY_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:cdl-dev-x-outbox-relay';

describe('names shared with @cdl/events', () => {
  it('agree on the event source, variables, model and metrics', () => {
    expect(EVENT_SOURCE).toBe(layout.EVENT_SOURCE);
    expect(EVENTS_ENV).toEqual(layout.EVENTS_ENV);
    expect(NOVA_MME).toEqual(layout.NOVA_MME);
    expect(OUTBOX_METRICS).toEqual(layout.OUTBOX_METRICS);
    expect(CASCADE_FIELDS).toEqual(layout.CASCADE_FIELDS);
    expect(BROWSE_FACETS_WINDOW_SECONDS).toBe(layout.BROWSE_FACETS_WINDOW_SECONDS);
    expect(PUBLIC_API_BASE_PATH).toBe(layout.PUBLIC_API_BASE_PATH);
    // The invalidator's paths are the ones CloudFront serves the Public API (and IIIF) at.
    expect(PUBLIC_API_PATH).toBe(`${layout.PUBLIC_API_BASE_PATH}/*`);
    expect(IIIF_PRESENTATION_PATH.startsWith(layout.PUBLIC_API_BASE_PATH)).toBe(true);
    expect(outboxRelayFunctionName(synthesized.stage)).toBe('cdl-dev-x-outbox-relay');
  });
});

describe('Api stack: outbox relay (S11a)', () => {
  it('runs the relay as a CdlFunction with two leases at a time at most', () => {
    api.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'cdl-dev-x-outbox-relay',
      Runtime: 'nodejs24.x',
      MemorySize: 512,
      Timeout: 60,
      ReservedConcurrentExecutions: 2,
      Environment: {
        Variables: Match.objectLike({
          CDL_EVENT_BUS: Match.anyValue(),
          CDL_STAGE: 'dev-x',
          CDL_DB_NAME: Match.anyValue(),
        }),
      },
    });
  });

  it('may use the Data API, put events on the stage bus, continue itself and report metrics', () => {
    const statements = statementsOf(apiResources, 'cdl-dev-x-outbox-relay');
    expect(actionsOf(statements)).toEqual(
      [
        ...DATA_API,
        ...XRAY,
        'events:PutEvents',
        'lambda:InvokeFunction',
        'cloudwatch:PutMetricData',
      ].sort(),
    );
    expect(statements.find((s) => s.Sid === 'ContinueItself')?.Resource).toBe(RELAY_ARN);
    const metrics = statements.find((s) => s.Sid === 'ReportBacklog');
    expect(metrics?.Condition).toEqual({ StringEquals: { 'cloudwatch:namespace': 'cdl' } });
    const putEvents = statements.find((s) => s.Action === 'events:PutEvents');
    expect(JSON.stringify(putEvents?.Resource)).toContain('Cdl-dev-x-Foundation');
  });

  it('sweeps once a day, never on a minute timer', () => {
    const rules = apiResources.filter(([, r]) => r.Type === 'AWS::Events::Rule');
    const scheduled = rules.filter(([, r]) => r.Properties?.['ScheduleExpression'] !== undefined);
    expect(scheduled.map(([, r]) => r.Properties?.['ScheduleExpression'])).toEqual([
      'cron(17 9 * * ? *)',
    ]);
    api.hasResourceProperties('AWS::Events::Rule', {
      Name: 'cdl-dev-x-outbox-sweep',
      Targets: [
        Match.objectLike({ Input: '{"sweep":true}', RetryPolicy: { MaximumRetryAttempts: 2 } }),
      ],
    });
  });

  it('alarms on a stale or exhausted backlog', () => {
    for (const [name, metric] of [
      ['cdl-dev-x-outbox-stale', 'OutboxOldestPendingAgeSeconds'],
      ['cdl-dev-x-outbox-exhausted', 'OutboxExhaustedEvents'],
    ] as const) {
      api.hasResourceProperties('AWS::CloudWatch::Alarm', {
        AlarmName: name,
        Namespace: 'cdl',
        MetricName: metric,
        Dimensions: [{ Name: 'Stage', Value: 'dev-x' }],
        Period: 86_400,
      });
    }
  });

  it('is nudged by the Admin API and the metadata jobs, by name', () => {
    for (const writer of ['cdl-dev-x-admin-api', 'cdl-dev-x-metadata-jobs']) {
      const [, fn] = functionNamed(apiResources, writer);
      expect(
        (fn.Properties?.['Environment'] as { Variables: Record<string, unknown> }).Variables[
          'CDL_OUTBOX_RELAY_FUNCTION'
        ],
        writer,
      ).toBe('cdl-dev-x-outbox-relay');
      const nudge = statementsOf(apiResources, writer).find((s) => s.Sid === 'NudgeOutboxRelay');
      expect(nudge, writer).toMatchObject({ Action: 'lambda:InvokeFunction', Resource: RELAY_ARN });
    }
  });
});

describe('Ingest stack: relay nudges (S11a)', () => {
  it('lets the batch and finalize steps nudge the relay, and no other step', () => {
    const nudgers = ingestResources
      .filter(([, r]) => r.Type === 'AWS::Lambda::Function')
      .filter(
        ([, r]) =>
          (r.Properties?.['Environment'] as { Variables?: Record<string, unknown> } | undefined)
            ?.Variables?.['CDL_OUTBOX_RELAY_FUNCTION'] !== undefined,
      )
      .map(([, r]) => r.Properties?.['FunctionName'])
      .sort();
    expect(nudgers).toEqual(['cdl-dev-x-ingest-batch', 'cdl-dev-x-ingest-finalize']);
    for (const name of nudgers) {
      const nudge = statementsOf(ingestResources, String(name)).find(
        (s) => s.Sid === 'NudgeOutboxRelay',
      );
      expect(nudge?.Resource).toBe(RELAY_ARN);
    }
  });
});

describe('Api stack: content embedder (S14a)', () => {
  it('queues the bus’s file-set-added events, encrypted, with dead letters after five receives', () => {
    api.hasResourceProperties('AWS::Events::Rule', {
      Name: 'cdl-dev-x-content-embedder',
      EventBusName: Match.anyValue(),
      EventPattern: {
        source: ['cdl.db'],
        'detail-type': ['work.changed'],
        detail: { change: ['file-set-added'] },
      },
    });
    api.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'cdl-dev-x-content-embedder',
      SqsManagedSseEnabled: true,
      VisibilityTimeout: 720,
      RedrivePolicy: { maxReceiveCount: 5, deadLetterTargetArn: Match.anyValue() },
    });
    api.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'cdl-dev-x-content-embedder-dlq',
      SqsManagedSseEnabled: true,
    });
    api.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'cdl-dev-x-content-embedder-dlq-not-empty',
    });
  });

  it('consumes the queue ten at a time, the stage’s batches at most (2 on dev), reporting partial failures', () => {
    api.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'cdl-dev-x-content-embedder',
      MemorySize: 1024,
      Timeout: 120,
      Environment: {
        Variables: Match.objectLike({
          CDL_IIIF_FUNCTION: 'cdl-dev-x-iiif-image',
          // Writes the 3,072-d rows the Public API's searches read (CDL_CONTENT_SEARCH).
          CDL_EMBEDDING_MODEL: 'nova-mme-3072',
        }),
      },
    });
    api.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      BatchSize: 10,
      MaximumBatchingWindowInSeconds: 5,
      FunctionResponseTypes: ['ReportBatchItemFailures'],
      ScalingConfig: { MaximumConcurrency: 2 },
    });
  });

  it('runs 14 batches at once on demo and 2 on share, which shares its Nova quota', () => {
    const scaling = (name: string) =>
      Object.values(
        synthStage(name).templates.api.findResources('AWS::Lambda::EventSourceMapping'),
      ).flatMap((mapping) => {
        const props = mapping['Properties'] as { FunctionName?: unknown; ScalingConfig?: unknown };
        return JSON.stringify(props.FunctionName).includes('ContentEmbedder')
          ? [props.ScalingConfig]
          : [];
      });
    expect(scaling('demo')).toEqual([{ MaximumConcurrency: 14 }]);
    expect(scaling('share')).toEqual([{ MaximumConcurrency: 2 }]);
  });

  it('may call Nova MME and the IIIF Function URL, and nothing else beyond its queue and data', () => {
    const statements = statementsOf(apiResources, 'cdl-dev-x-content-embedder');
    const iiif = 'arn:aws:lambda:us-east-1:123456789012:function:cdl-dev-x-iiif-image';
    expect(statements.find((s) => s.Sid === 'EmbedWithNova')).toMatchObject({
      Action: 'bedrock:InvokeModel',
      Resource:
        'arn:aws:bedrock:us-east-1::foundation-model/amazon.nova-2-multimodal-embeddings-v1:0',
    });
    const render = statements.find((s) => s.Sid === 'RenderImagesThroughIiif');
    expect([render?.Action].flat().sort()).toEqual([
      'lambda:InvokeFunction',
      'lambda:InvokeFunctionUrl',
    ]);
    expect(render?.Resource).toBe(iiif);
    expect(statements.find((s) => s.Sid === 'FindIiifFunctionUrl')?.Resource).toBe(iiif);
    expect(statements.find((s) => s.Sid === 'ContinueBackfill')?.Resource).toBe(
      'arn:aws:lambda:us-east-1:123456789012:function:cdl-dev-x-content-embedder',
    );
    const wildcard = statements.filter((s) => s.Resource === '*').flatMap((s) => s.Action);
    expect([wildcard].flat().sort()).toEqual(XRAY);
    expect(actionsOf(statements).filter((a) => !DATA_API.includes(a) && !XRAY.includes(a))).toEqual(
      [
        'bedrock:InvokeModel',
        'lambda:GetFunctionUrlConfig',
        'lambda:InvokeFunction',
        'lambda:InvokeFunction',
        'lambda:InvokeFunctionUrl',
        'sqs:ChangeMessageVisibility',
        'sqs:DeleteMessage',
        'sqs:GetQueueAttributes',
        'sqs:GetQueueUrl',
        'sqs:ReceiveMessage',
        // S2: the rest of a long transcript goes back on its own queue.
        'sqs:SendMessage',
      ].sort(),
    );
  });

  it('updates only after the migrator Trigger ran', () => {
    const trigger = synthesized.stacks.data.migrationTrigger;
    expect(synthesized.stacks.api.contentEmbedder.function.function.node.dependencies).toContain(
      trigger,
    );
    expect(synthesized.stacks.api.outboxRelay.function.function.node.dependencies).toContain(
      trigger,
    );
    expect(synthesized.stacks.api.collectionCascade.function.function.node.dependencies).toContain(
      trigger,
    );
  });
});

const SQS_CONSUME = [
  'sqs:ChangeMessageVisibility',
  'sqs:DeleteMessage',
  'sqs:GetQueueAttributes',
  'sqs:GetQueueUrl',
  'sqs:ReceiveMessage',
];

describe('Api stack: collection cascade (S11b)', () => {
  it('queues deletes and updates of fields members show, with dead letters after five receives', () => {
    api.hasResourceProperties('AWS::Events::Rule', {
      Name: 'cdl-dev-x-collection-cascade',
      EventBusName: Match.anyValue(),
      EventPattern: {
        source: ['cdl.db'],
        'detail-type': ['collection.changed'],
        detail: {
          $or: [
            { change: ['deleted'] },
            { change: ['updated'], fields: ['published', 'slug', 'title', 'visibility'] },
          ],
        },
      },
    });
    api.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'cdl-dev-x-collection-cascade',
      SqsManagedSseEnabled: true,
      VisibilityTimeout: 720,
      RedrivePolicy: { maxReceiveCount: 5, deadLetterTargetArn: Match.anyValue() },
    });
    api.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'cdl-dev-x-collection-cascade-dlq',
      SqsManagedSseEnabled: true,
      MessageRetentionPeriod: 1_209_600,
    });
    api.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'cdl-dev-x-collection-cascade-dlq-not-empty',
      MetricName: 'ApproximateNumberOfMessagesVisible',
      Threshold: 1,
    });
  });

  it('consumes ten at a time, two batches at most, and knows its queue and the relay', () => {
    api.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'cdl-dev-x-collection-cascade',
      MemorySize: 512,
      Timeout: 120,
      Environment: {
        Variables: Match.objectLike({
          CDL_CASCADE_QUEUE_URL: Match.anyValue(),
          CDL_OUTBOX_RELAY_FUNCTION: 'cdl-dev-x-outbox-relay',
          CDL_DB_NAME: Match.anyValue(),
        }),
      },
    });
    const mapping = apiResources.find(
      ([, r]) =>
        r.Type === 'AWS::Lambda::EventSourceMapping' &&
        JSON.stringify(r.Properties?.['FunctionName']).includes('CollectionCascade'),
    );
    expect(mapping?.[1].Properties).toMatchObject({
      BatchSize: 10,
      FunctionResponseTypes: ['ReportBatchItemFailures'],
      ScalingConfig: { MaximumConcurrency: 2 },
    });
  });

  it('may use the Data API, its own queue (to continue) and nudge the relay, nothing else', () => {
    const statements = statementsOf(apiResources, 'cdl-dev-x-collection-cascade');
    expect(actionsOf(statements)).toEqual(
      [...DATA_API, ...XRAY, ...SQS_CONSUME, 'sqs:SendMessage', 'lambda:InvokeFunction'].sort(),
    );
    expect(statements.find((s) => s.Sid === 'NudgeOutboxRelay')?.Resource).toBe(RELAY_ARN);
    const send = statements.find((s) => [s.Action].flat().includes('sqs:SendMessage'));
    expect(JSON.stringify(send?.Resource)).toContain('CollectionCascadeQueue');
  });
});

describe('Api stack: browse-facets refresher (ADR 0046)', () => {
  it('queues work and membership changes from the stage bus, with dead letters after five receives', () => {
    api.hasResourceProperties('AWS::Events::Rule', {
      Name: 'cdl-dev-x-browse-facets',
      EventBusName: Match.anyValue(),
      EventPattern: {
        source: ['cdl.db'],
        'detail-type': ['work.changed', 'collection.changed'],
        detail: {
          change: ['updated', 'deleted', 'document-rebuilt', 'member-added', 'member-removed'],
        },
      },
    });
    api.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'cdl-dev-x-browse-facets',
      SqsManagedSseEnabled: true,
      VisibilityTimeout: 720,
      RedrivePolicy: { maxReceiveCount: 5, deadLetterTargetArn: Match.anyValue() },
    });
    api.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'cdl-dev-x-browse-facets-dlq-not-empty',
      Threshold: 1,
    });
  });

  it('gathers changes for 20 s, two batches at most, and may use only the Data API', () => {
    api.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'cdl-dev-x-browse-facets',
      MemorySize: 256,
      Timeout: 120,
      Environment: { Variables: Match.objectLike({ CDL_DB_NAME: Match.anyValue() }) },
    });
    const mapping = apiResources.find(
      ([, r]) =>
        r.Type === 'AWS::Lambda::EventSourceMapping' &&
        JSON.stringify(r.Properties?.['FunctionName']).includes('BrowseFacets'),
    );
    expect(mapping?.[1].Properties).toMatchObject({
      BatchSize: 1000,
      MaximumBatchingWindowInSeconds: 20,
      FunctionResponseTypes: ['ReportBatchItemFailures'],
      ScalingConfig: { MaximumConcurrency: 2 },
    });
    const statements = statementsOf(apiResources, 'cdl-dev-x-browse-facets');
    expect(actionsOf(statements)).toEqual([...DATA_API, ...XRAY, ...SQS_CONSUME].sort());
  });
});

describe('Edge stack: CloudFront invalidator (S11b)', () => {
  it('queues work and collection edits from the stage bus, with dead letters after five receives', () => {
    edge.hasResourceProperties('AWS::Events::Rule', {
      Name: 'cdl-dev-x-cache-invalidator',
      EventBusName: Match.anyValue(),
      EventPattern: {
        source: ['cdl.db'],
        'detail-type': ['work.changed', 'collection.changed'],
        detail: {
          change: [
            'updated',
            'deleted',
            'document-rebuilt',
            'member-added',
            'member-moved',
            'member-removed',
          ],
        },
      },
    });
    edge.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'cdl-dev-x-cache-invalidator',
      SqsManagedSseEnabled: true,
      VisibilityTimeout: 180,
      RedrivePolicy: { maxReceiveCount: 5, deadLetterTargetArn: Match.anyValue() },
    });
    edge.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'cdl-dev-x-cache-invalidator-dlq',
      SqsManagedSseEnabled: true,
    });
    edge.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'cdl-dev-x-cache-invalidator-dlq-not-empty',
    });
  });

  it('batches up to five seconds and knows the stage distribution, not the database', () => {
    const [, fn] = functionNamed(edgeResources, 'cdl-dev-x-cache-invalidator');
    const variables = (fn.Properties?.['Environment'] as { Variables: Record<string, unknown> })
      .Variables;
    expect(JSON.stringify(variables['CDL_DISTRIBUTION_ID'])).toMatch(/^\{"Ref":"Distribution/);
    expect(Object.keys(variables).filter((name) => name.startsWith('CDL_'))).toEqual([
      'CDL_DISTRIBUTION_ID',
    ]);
    edge.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      BatchSize: 100,
      MaximumBatchingWindowInSeconds: 5,
      FunctionResponseTypes: ['ReportBatchItemFailures'],
      ScalingConfig: { MaximumConcurrency: 2 },
    });
  });

  it('may invalidate the stage distribution and read its queue, nothing else', () => {
    const statements = statementsOf(edgeResources, 'cdl-dev-x-cache-invalidator');
    expect(actionsOf(statements)).toEqual(
      [...XRAY, ...SQS_CONSUME, 'cloudfront:CreateInvalidation'].sort(),
    );
    const invalidate = statements.find((s) => s.Action === 'cloudfront:CreateInvalidation');
    const resource = JSON.stringify(invalidate?.Resource);
    expect(resource).toContain(':cloudfront::');
    expect(resource).toContain('distribution/');
    expect(resource).toMatch(/"Ref":"Distribution/);
  });
});
