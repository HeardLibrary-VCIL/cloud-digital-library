import { Duration, Stack, Validations } from 'aws-cdk-lib';
import type * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sources from 'aws-cdk-lib/aws-lambda-event-sources';
import type * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type * as triggers from 'aws-cdk-lib/triggers';
import { Construct } from 'constructs';
import { join } from 'node:path';
import { resourceName, type StageConfig } from '../stages.js';
import { CdlFunction, REPO_ROOT } from './cdl-function.js';
import { dataApiEnvironment, grantDataApiAccess, type DataApiDatabase } from './data-api-access.js';

/**
 * Values match `EVENT_SOURCE`, `EVENTS_ENV`, `NOVA_MME`, `TRANSCRIPT_NOVA_MME`,
 * `OUTBOX_METRICS`, `CASCADE_FIELDS` and `PUBLIC_API_BASE_PATH` in `@cdl/events`.
 */
export const EVENT_SOURCE = 'cdl.db';
export const EVENTS_ENV = {
  relayFunction: 'CDL_OUTBOX_RELAY_FUNCTION',
  eventBus: 'CDL_EVENT_BUS',
  stage: 'CDL_STAGE',
  iiifFunction: 'CDL_IIIF_FUNCTION',
  contentSearch: 'CDL_CONTENT_SEARCH',
  embeddingModel: 'CDL_EMBEDDING_MODEL',
  transcriptEmbeddingModel: 'CDL_TRANSCRIPT_EMBEDDING_MODEL',
  embedderQueue: 'CDL_EMBEDDER_QUEUE_URL',
  cascadeQueue: 'CDL_CASCADE_QUEUE_URL',
  distribution: 'CDL_DISTRIBUTION_ID',
} as const;
export const NOVA_MME = {
  modelId: 'amazon.nova-2-multimodal-embeddings-v1:0',
  key: 'nova-mme-3072',
  dimension: 3072,
} as const;
export const TRANSCRIPT_NOVA_MME = {
  modelId: NOVA_MME.modelId,
  key: 'nova-mme-1024',
  dimension: 1024,
} as const;
export const OUTBOX_METRICS = {
  namespace: 'cdl',
  pending: 'OutboxPendingEvents',
  oldestPendingAge: 'OutboxOldestPendingAgeSeconds',
  exhausted: 'OutboxExhaustedEvents',
} as const;

export const CASCADE_FIELDS = ['published', 'slug', 'title', 'visibility'] as const;
export const PUBLIC_API_BASE_PATH = '/api/v1';

const RELAY_NAME = 'outbox-relay';
const EMBEDDER_NAME = 'content-embedder';
const CASCADE_NAME = 'collection-cascade';
const INVALIDATOR_NAME = 'cache-invalidator';
const BROWSE_FACETS_NAME = 'browse-facets';
/** Matches `BROWSE_FACETS_WINDOW_SECONDS` in `@cdl/events`. */
export const BROWSE_FACETS_WINDOW_SECONDS = 20;

/** The relay's name: deterministic, so writers in any stack can be granted the nudge literally. */
export function outboxRelayFunctionName(stage: StageConfig): string {
  return resourceName(stage, RELAY_NAME);
}

function functionArn(scope: Construct, name: string): string {
  const { partition, region, account } = Stack.of(scope);
  return `arn:${partition}:lambda:${region}:${account}:function:${name}`;
}

/**
 * Lets a writer nudge the relay after it commits (S11a, ADR 0039): the relay's name in
 * `CDL_OUTBOX_RELAY_FUNCTION` and `lambda:InvokeFunction` on it, by literal ARN.
 */
export function enableRelayNudge(writer: CdlFunction, stage: StageConfig): void {
  const name = outboxRelayFunctionName(stage);
  writer.function.addEnvironment(EVENTS_ENV.relayFunction, name);
  writer.role.addToPolicy(
    new iam.PolicyStatement({
      sid: 'NudgeOutboxRelay',
      actions: ['lambda:InvokeFunction'],
      resources: [functionArn(writer, name)],
    }),
  );
}

/**
 * Search with image results (S14b, ADR 0041): the Public API embeds each new query with Nova MME
 * (`CDL_CONTENT_SEARCH` names the image rows' model key; without it, keyword search only) and may
 * invoke that one model. Its own limits (cache, rate, time, breaker) bound what anonymous callers
 * can spend.
 */
export function enableContentSearch(fn: CdlFunction): void {
  const { partition, region } = Stack.of(fn);
  fn.function.addEnvironment(EVENTS_ENV.contentSearch, NOVA_MME.key);
  fn.role.addToPolicy(
    new iam.PolicyStatement({
      sid: 'EmbedSearchQueries',
      actions: ['bedrock:InvokeModel'],
      resources: [`arn:${partition}:bedrock:${region}::foundation-model/${NOVA_MME.modelId}`],
    }),
  );
}

interface OutboxConsumerProps {
  readonly stage: StageConfig;
  readonly database: DataApiDatabase;
  readonly eventBus: events.EventBus;
  readonly alarmTopic: sns.ITopic;
  /** The migrator Trigger: the function updates only after it ran. */
  readonly executeAfter: triggers.Trigger;
}

function alarmOn(
  scope: Construct,
  id: string,
  stage: StageConfig,
  topic: sns.ITopic,
  props: Omit<cloudwatch.AlarmProps, 'actionsEnabled'>,
): cloudwatch.Alarm {
  const alarm = new cloudwatch.Alarm(scope, id, { ...props, actionsEnabled: stage.alarmsEnabled });
  alarm.addAlarmAction(new actions.SnsAction(topic));
  return alarm;
}

/**
 * The outbox relay (S11a, ADR 0039): one function that leases pending outbox rows and puts them
 * on the stage bus `cdl-<stage>`. Writers invoke it asynchronously after they commit; a daily
 * rule runs the sweep (prune, backlog metrics, publish whatever a lost nudge left). No poller:
 * a per-minute schedule would keep Aurora awake.
 */
export class OutboxRelay extends Construct {
  readonly function: CdlFunction;

  constructor(scope: Construct, id: string, props: OutboxConsumerProps) {
    super(scope, id);
    const { stage } = props;
    this.function = new CdlFunction(this, 'Function', {
      stage,
      name: RELAY_NAME,
      description: `Publishes outbox rows of ${stage.prefix} to its event bus`,
      entry: join(REPO_ROOT, 'packages/events/src/lambda/relay.ts'),
      memorySize: 512,
      timeout: Duration.minutes(1),
      // Leases use SKIP LOCKED, so runs never share rows; two at a time is plenty.
      reservedConcurrentExecutions: 2,
      environment: {
        ...dataApiEnvironment(props.database),
        [EVENTS_ENV.eventBus]: props.eventBus.eventBusName,
        [EVENTS_ENV.stage]: stage.name,
      },
      alarmTopic: props.alarmTopic,
    });
    const fn = this.function.function;
    grantDataApiAccess(props.database, fn);
    props.executeAfter.executeBefore(fn);
    props.eventBus.grantPutEventsTo(fn);
    const role = this.function.role;
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ContinueItself',
        actions: ['lambda:InvokeFunction'],
        resources: [functionArn(this, outboxRelayFunctionName(stage))],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReportBacklog',
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
        conditions: { StringEquals: { 'cloudwatch:namespace': OUTBOX_METRICS.namespace } },
      }),
    );
    Validations.of(role).acknowledge({
      id: 'AwsSolutions-IAM5[Resource::*]',
      reason:
        'cloudwatch:PutMetricData supports no resource-level permissions; the grant is limited ' +
        `to the ${OUTBOX_METRICS.namespace} namespace by condition (and X-Ray needs "*" too).`,
    });

    new events.Rule(this, 'DailySweep', {
      ruleName: resourceName(stage, 'outbox-sweep'),
      description: `Daily outbox sweep of ${stage.prefix}: prune, report the backlog, publish`,
      schedule: events.Schedule.cron({ minute: '17', hour: '9' }),
      targets: [
        new targets.LambdaFunction(fn, {
          event: events.RuleTargetInput.fromObject({ sweep: true }),
          retryAttempts: 2,
        }),
      ],
    });

    const backlogMetric = (metricName: string) =>
      new cloudwatch.Metric({
        namespace: OUTBOX_METRICS.namespace,
        metricName,
        dimensionsMap: { Stage: stage.name },
        // The sweep reports once a day.
        period: Duration.days(1),
        statistic: cloudwatch.Stats.MAXIMUM,
      });
    alarmOn(this, 'StaleBacklogAlarm', stage, props.alarmTopic, {
      alarmName: `${resourceName(stage, 'outbox')}-stale`,
      alarmDescription:
        `The oldest unpublished outbox row of ${stage.prefix} was more than 15 minutes old at ` +
        'the daily sweep: nudges are not reaching the relay, or the bus rejects events',
      metric: backlogMetric(OUTBOX_METRICS.oldestPendingAge),
      threshold: 900,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    alarmOn(this, 'ExhaustedAlarm', stage, props.alarmTopic, {
      alarmName: `${resourceName(stage, 'outbox')}-exhausted`,
      alarmDescription: `Outbox rows of ${stage.prefix} failed to publish ten times and wait`,
      metric: backlogMetric(OUTBOX_METRICS.exhausted),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
  }
}

export interface ContentEmbedderProps extends OutboxConsumerProps {
  /** The IIIF image function (deterministic name), whose Function URL serves the JPEGs. */
  readonly iiifFunctionName: string;
}

/**
 * The content embedder (S14a, ADR 0040): `file-set-added` events from the stage bus reach an
 * encrypted SQS queue (dead letters after five receives); the function renders each new image
 * through the IIIF Function URL, embeds it with Amazon Nova Multimodal Embeddings and stores
 * the vector in Postgres (pgvector). The queue's concurrency is per stage
 * (`contentEmbedderConcurrency`: 14 on demo, 2 elsewhere), under Nova's 2,000 requests a minute
 * per account. `npm run embed:backfill` invokes the same function for images ingested earlier.
 * S2: `transcript-updated` events reach the same queue through a second rule, and the function
 * embeds the transcript's windows as text (Nova MME, 1,024-d), leaving the rest of a long
 * transcript on its own queue.
 */
export class ContentEmbedder extends Construct {
  readonly function: CdlFunction;
  readonly queue: sqs.Queue;
  readonly deadLetters: sqs.Queue;

  constructor(scope: Construct, id: string, props: ContentEmbedderProps) {
    super(scope, id);
    const { stage } = props;
    const { partition, region } = Stack.of(this);
    const timeout = Duration.minutes(2);

    this.deadLetters = new sqs.Queue(this, 'DeadLetters', {
      queueName: resourceName(stage, 'content-embedder-dlq'),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
      removalPolicy: stage.removalPolicy,
    });
    Validations.of(this.deadLetters).acknowledge({
      id: 'AwsSolutions-SQS3',
      reason: 'This queue is the dead-letter queue.',
    });
    this.queue = new sqs.Queue(this, 'Queue', {
      queueName: resourceName(stage, EMBEDDER_NAME),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      // AWS's guidance for SQS event sources: six times the function timeout.
      visibilityTimeout: Duration.minutes(timeout.toMinutes() * 6),
      retentionPeriod: Duration.days(4),
      deadLetterQueue: { queue: this.deadLetters, maxReceiveCount: 5 },
      removalPolicy: stage.removalPolicy,
    });

    new events.Rule(this, 'FileSetAdded', {
      ruleName: resourceName(stage, 'content-embedder'),
      description: `Finished file sets of ${stage.prefix} to the content embedder`,
      eventBus: props.eventBus,
      eventPattern: {
        source: [EVENT_SOURCE],
        detailType: ['work.changed'],
        detail: { change: ['file-set-added'] },
      },
      targets: [new targets.SqsQueue(this.queue)],
    });
    new events.Rule(this, 'TranscriptUpdated', {
      ruleName: resourceName(stage, 'content-embedder-transcripts'),
      description: `Stored transcripts of ${stage.prefix} to the content embedder`,
      eventBus: props.eventBus,
      eventPattern: {
        source: [EVENT_SOURCE],
        detailType: ['work.changed'],
        detail: { change: ['transcript-updated'] },
      },
      targets: [new targets.SqsQueue(this.queue)],
    });

    this.function = new CdlFunction(this, 'Function', {
      stage,
      name: EMBEDDER_NAME,
      description: `Embeds new images of ${stage.prefix} with Nova MME into pgvector`,
      entry: join(REPO_ROOT, 'packages/events/src/lambda/embed.ts'),
      memorySize: 1024,
      timeout,
      environment: {
        ...dataApiEnvironment(props.database),
        [EVENTS_ENV.iiifFunction]: props.iiifFunctionName,
        // The rows it writes; the Public API's CDL_CONTENT_SEARCH reads the same model.
        [EVENTS_ENV.embeddingModel]: NOVA_MME.key,
        // Transcript windows' rows (S2): the same Nova model at 1,024-d.
        [EVENTS_ENV.transcriptEmbeddingModel]: TRANSCRIPT_NOVA_MME.key,
        [EVENTS_ENV.embedderQueue]: this.queue.queueUrl,
      },
      alarmTopic: props.alarmTopic,
    });
    const fn = this.function.function;
    grantDataApiAccess(props.database, fn);
    props.executeAfter.executeBefore(fn);
    // Continuations: the rest of a long transcript goes back on the queue.
    this.queue.grantSendMessages(fn);
    fn.addEventSource(
      new sources.SqsEventSource(this.queue, {
        batchSize: 10,
        maxBatchingWindow: Duration.seconds(5),
        reportBatchItemFailures: true,
        maxConcurrency: stage.contentEmbedderConcurrency,
      }),
    );

    const role = this.function.role;
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'EmbedWithNova',
        actions: ['bedrock:InvokeModel'],
        resources: [`arn:${partition}:bedrock:${region}::foundation-model/${NOVA_MME.modelId}`],
      }),
    );
    const iiifArn = functionArn(this, props.iiifFunctionName);
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'RenderImagesThroughIiif',
        // Function URLs with AWS_IAM auth need both actions from the caller.
        actions: ['lambda:InvokeFunctionUrl', 'lambda:InvokeFunction'],
        resources: [iiifArn],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'FindIiifFunctionUrl',
        actions: ['lambda:GetFunctionUrlConfig'],
        resources: [iiifArn],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ContinueBackfill',
        actions: ['lambda:InvokeFunction'],
        resources: [functionArn(this, resourceName(stage, EMBEDDER_NAME))],
      }),
    );

    alarmOn(this, 'DeadLettersAlarm', stage, props.alarmTopic, {
      alarmName: `${resourceName(stage, 'content-embedder-dlq')}-not-empty`,
      alarmDescription: `File sets of ${stage.prefix} the embedder failed five times`,
      metric: this.deadLetters.metricApproximateNumberOfMessagesVisible({
        period: Duration.minutes(5),
        statistic: cloudwatch.Stats.MAXIMUM,
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
  }
}

/**
 * A consumer's encrypted queue and its dead-letter queue (five receives), with an alarm when a
 * message lands there. The visibility timeout is six times the function's, as AWS advises for
 * SQS event sources.
 */
function consumerQueues(
  scope: Construct,
  stage: StageConfig,
  alarmTopic: sns.ITopic,
  options: { readonly name: string; readonly timeout: Duration; readonly dlqAlarm: string },
): { queue: sqs.Queue; deadLetters: sqs.Queue } {
  const deadLetters = new sqs.Queue(scope, 'DeadLetters', {
    queueName: resourceName(stage, `${options.name}-dlq`),
    encryption: sqs.QueueEncryption.SQS_MANAGED,
    enforceSSL: true,
    retentionPeriod: Duration.days(14),
    removalPolicy: stage.removalPolicy,
  });
  Validations.of(deadLetters).acknowledge({
    id: 'AwsSolutions-SQS3',
    reason: 'This queue is the dead-letter queue.',
  });
  const queue = new sqs.Queue(scope, 'Queue', {
    queueName: resourceName(stage, options.name),
    encryption: sqs.QueueEncryption.SQS_MANAGED,
    enforceSSL: true,
    visibilityTimeout: Duration.seconds(options.timeout.toSeconds() * 6),
    retentionPeriod: Duration.days(4),
    deadLetterQueue: { queue: deadLetters, maxReceiveCount: 5 },
    removalPolicy: stage.removalPolicy,
  });
  alarmOn(scope, 'DeadLettersAlarm', stage, alarmTopic, {
    alarmName: `${resourceName(stage, `${options.name}-dlq`)}-not-empty`,
    alarmDescription: options.dlqAlarm,
    metric: deadLetters.metricApproximateNumberOfMessagesVisible({
      period: Duration.minutes(5),
      statistic: cloudwatch.Stats.MAXIMUM,
    }),
    threshold: 1,
    evaluationPeriods: 1,
    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  });
  return { queue, deadLetters };
}

/**
 * The collection cascade (S11b, ADR 0042): `collection.changed` events that change what members'
 * search documents say (a delete, or an update of the title, slug, published flag or
 * visibility) reach its queue; the function rebuilds those documents 500 per transaction,
 * appends a `document-rebuilt` event per work and nudges the relay. A cascade that runs short of
 * time leaves the rest on its own queue. Concurrency 2.
 */
export class CollectionCascade extends Construct {
  readonly function: CdlFunction;
  readonly queue: sqs.Queue;
  readonly deadLetters: sqs.Queue;

  constructor(scope: Construct, id: string, props: OutboxConsumerProps) {
    super(scope, id);
    const { stage } = props;
    const timeout = Duration.minutes(2);
    ({ queue: this.queue, deadLetters: this.deadLetters } = consumerQueues(
      this,
      stage,
      props.alarmTopic,
      {
        name: CASCADE_NAME,
        timeout,
        dlqAlarm: `Collection changes of ${stage.prefix} the cascade failed five times: members' documents may be stale`,
      },
    ));

    new events.Rule(this, 'CollectionChanged', {
      ruleName: resourceName(stage, CASCADE_NAME),
      description: `Collection changes of ${stage.prefix} that members' documents show, to the cascade`,
      eventBus: props.eventBus,
      eventPattern: {
        source: [EVENT_SOURCE],
        detailType: ['collection.changed'],
        detail: {
          $or: [{ change: ['deleted'] }, { change: ['updated'], fields: [...CASCADE_FIELDS] }],
        },
      },
      targets: [new targets.SqsQueue(this.queue)],
    });

    this.function = new CdlFunction(this, 'Function', {
      stage,
      name: CASCADE_NAME,
      description: `Rebuilds member documents of ${stage.prefix} after collection changes`,
      entry: join(REPO_ROOT, 'packages/events/src/lambda/cascade.ts'),
      memorySize: 512,
      timeout,
      environment: {
        ...dataApiEnvironment(props.database),
        [EVENTS_ENV.cascadeQueue]: this.queue.queueUrl,
      },
      alarmTopic: props.alarmTopic,
    });
    const fn = this.function.function;
    grantDataApiAccess(props.database, fn);
    props.executeAfter.executeBefore(fn);
    // Continuations: the rest of a long cascade goes back on the queue.
    this.queue.grantSendMessages(fn);
    enableRelayNudge(this.function, stage);
    fn.addEventSource(
      new sources.SqsEventSource(this.queue, {
        batchSize: 10,
        reportBatchItemFailures: true,
        maxConcurrency: 2,
      }),
    );
  }
}

/**
 * The browse-facets refresher (ADR 0046): work and collection changes that can change what a
 * search without a query counts (a work's update, delete or rebuilt document; a membership)
 * reach its queue, which gathers them for up to `BROWSE_FACETS_WINDOW_SECONDS`; each batch
 * counts every browse scope again in one transaction. Nothing runs while nothing changes, so
 * Aurora still pauses. Concurrency 2, the event source's least: a refresh waits for the other's
 * lock and skips when that one already counted its changes.
 */
export class BrowseFacetsRefresher extends Construct {
  readonly function: CdlFunction;
  readonly queue: sqs.Queue;
  readonly deadLetters: sqs.Queue;

  constructor(scope: Construct, id: string, props: OutboxConsumerProps) {
    super(scope, id);
    const { stage } = props;
    const timeout = Duration.minutes(2);
    ({ queue: this.queue, deadLetters: this.deadLetters } = consumerQueues(
      this,
      stage,
      props.alarmTopic,
      {
        name: BROWSE_FACETS_NAME,
        timeout,
        dlqAlarm: `Changes of ${stage.prefix} the browse-facets refresher failed to count five times: browse totals and facets may be stale`,
      },
    ));

    new events.Rule(this, 'Changes', {
      ruleName: resourceName(stage, BROWSE_FACETS_NAME),
      description: `Work and membership changes of ${stage.prefix} to the browse-facets refresher`,
      eventBus: props.eventBus,
      eventPattern: {
        source: [EVENT_SOURCE],
        detailType: ['work.changed', 'collection.changed'],
        // New works are never public; collection titles and visibility are read at search time.
        detail: {
          change: ['updated', 'deleted', 'document-rebuilt', 'member-added', 'member-removed'],
        },
      },
      targets: [new targets.SqsQueue(this.queue)],
    });

    this.function = new CdlFunction(this, 'Function', {
      stage,
      name: BROWSE_FACETS_NAME,
      description: `Counts the browse facets of ${stage.prefix} after changes`,
      entry: join(REPO_ROOT, 'packages/events/src/lambda/browse-facets.ts'),
      memorySize: 256,
      timeout,
      environment: dataApiEnvironment(props.database),
      alarmTopic: props.alarmTopic,
    });
    const fn = this.function.function;
    grantDataApiAccess(props.database, fn);
    props.executeAfter.executeBefore(fn);
    fn.addEventSource(
      new sources.SqsEventSource(this.queue, {
        // A refresh covers any number of changes: gather a window's worth (6 MB at most).
        batchSize: 1000,
        maxBatchingWindow: Duration.seconds(BROWSE_FACETS_WINDOW_SECONDS),
        reportBatchItemFailures: true,
        maxConcurrency: 2,
      }),
    );
  }
}

export interface CacheInvalidatorProps {
  readonly stage: StageConfig;
  readonly eventBus: events.EventBus;
  readonly alarmTopic: sns.ITopic;
  /** The stage distribution, which serves the Public API at `/api/v1/*`. */
  readonly distribution: cloudfront.IDistribution;
}

/**
 * The CloudFront invalidator (S11b, ADR 0042), in the Edge stack beside the distribution: work
 * and collection changes from the stage bus reach its queue, batched for up to five seconds, and
 * each batch becomes one `CreateInvalidation` of the cached Public API answers it made stale. No
 * database access; concurrency 2 keeps it within CloudFront's in-progress invalidation limits.
 */
export class CacheInvalidator extends Construct {
  readonly function: CdlFunction;
  readonly queue: sqs.Queue;
  readonly deadLetters: sqs.Queue;

  constructor(scope: Construct, id: string, props: CacheInvalidatorProps) {
    super(scope, id);
    const { stage } = props;
    const timeout = Duration.seconds(30);
    ({ queue: this.queue, deadLetters: this.deadLetters } = consumerQueues(
      this,
      stage,
      props.alarmTopic,
      {
        name: INVALIDATOR_NAME,
        timeout,
        dlqAlarm: `Changes of ${stage.prefix} CloudFront could not invalidate five times: answers stay cached until their TTL`,
      },
    ));

    new events.Rule(this, 'Changes', {
      ruleName: resourceName(stage, INVALIDATOR_NAME),
      description: `Work and collection changes of ${stage.prefix} to the CloudFront invalidator`,
      eventBus: props.eventBus,
      eventPattern: {
        source: [EVENT_SOURCE],
        detailType: ['work.changed', 'collection.changed'],
        // `document-rebuilt` exists only for works, `member-*` only for collections.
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
      targets: [new targets.SqsQueue(this.queue)],
    });

    this.function = new CdlFunction(this, 'Function', {
      stage,
      name: INVALIDATOR_NAME,
      description: `Invalidates cached Public API answers of ${stage.prefix} after edits`,
      entry: join(REPO_ROOT, 'packages/events/src/lambda/invalidate.ts'),
      memorySize: 256,
      timeout,
      environment: { [EVENTS_ENV.distribution]: props.distribution.distributionId },
      alarmTopic: props.alarmTopic,
    });
    props.distribution.grantCreateInvalidation(this.function.function);
    this.function.function.addEventSource(
      new sources.SqsEventSource(this.queue, {
        batchSize: 100,
        maxBatchingWindow: Duration.seconds(5),
        reportBatchItemFailures: true,
        maxConcurrency: 2,
      }),
    );
  }
}
