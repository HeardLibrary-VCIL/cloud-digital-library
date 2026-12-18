import { CfnOutput, Duration, Stack, Validations, type StackProps } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as destinations from 'aws-cdk-lib/aws-lambda-destinations';
import type * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';
import { join } from 'node:path';
import { CdlFunction, REPO_ROOT } from '../constructs/cdl-function.js';
import { dataApiEnvironment, grantDataApiAccess } from '../constructs/data-api-access.js';
import { IngestWorkflow } from '../constructs/ingest-workflow.js';
import { enableRelayNudge } from '../constructs/outbox-events.js';
import { resourceName, type StageConfig } from '../stages.js';
import type { DataStack } from './data-stack.js';

export interface IngestStackProps extends StackProps {
  readonly stage: StageConfig;
  readonly data: DataStack;
  readonly alarmTopic: sns.ITopic;
}

/** Key prefix of batch uploads in the ingest bucket (`BATCHES_PREFIX` in `@cdl/ingest`). */
export const BATCHES_PREFIX = 'batches/';

/** Variable names match `INGEST_ENV` in `@cdl/ingest`. */
export const INGEST_ENV = {
  bucket: 'CDL_INGEST_BUCKET',
  validatorFunction: 'CDL_INGEST_VALIDATOR_FUNCTION',
  stateMachine: 'CDL_INGEST_STATE_MACHINE',
  mastersBucket: 'CDL_MASTERS_BUCKET',
  derivativesBucket: 'CDL_DERIVATIVES_BUCKET',
  artifactsBucket: 'CDL_ARTIFACTS_BUCKET',
  mediaBucket: 'CDL_MEDIA_BUCKET',
  stage: 'CDL_STAGE',
  ingestibleWorkTypes: 'CDL_INGESTIBLE_WORK_TYPES',
} as const;

/**
 * Work types the validator lets a batch ingest (`CDL_INGESTIBLE_WORK_TYPES`, S16, ADR 0032):
 * code for a new type deploys dark and a type is added here once its processing is complete
 * (video and audio: S16b, ADR 0033).
 */
export const INGESTIBLE_WORK_TYPES = ['image', 'video', 'audio', 'document'] as const;

/** Build plan §6.4: ingest-validate runs with 1 GB for up to 5 minutes. */
export const VALIDATOR_TIMEOUT = Duration.minutes(5);

const VALIDATOR_NAME = 'ingest-validate';

/** The validator's function name; deterministic so the Api stack can grant invoke literally. */
export function validatorFunctionName(stage: StageConfig): string {
  return resourceName(stage, VALIDATOR_NAME);
}

/**
 * Stateless batch ingest (build plan §6.2, §6.4). S5a: the `ingest-validate` function, which
 * the Admin API invokes asynchronously to check a batch's sheet and uploads (ADR 0023). S5b:
 * the IngestBatch state machine with its ProcessFileSet child workflow and step functions,
 * which approval starts (ADR 0025, ADR 0026), and the dead-letter queue of failed asynchronous
 * validator invocations.
 */
export class IngestStack extends Stack {
  readonly validator: CdlFunction;
  readonly workflow: IngestWorkflow;
  readonly deadLetters: sqs.Queue;

  constructor(scope: Construct, id: string, props: IngestStackProps) {
    super(scope, id, props);
    const { stage, data } = props;
    const ingestBucket = data.ingestBucket.literalName;
    const partition = Stack.of(this).partition;

    this.validator = new CdlFunction(this, 'ValidateFunction', {
      stage,
      name: VALIDATOR_NAME,
      description: `Validates ingest batch sheets and uploads of ${stage.prefix}`,
      entry: join(REPO_ROOT, 'packages/ingest/src/lambda/validate.ts'),
      memorySize: 1024,
      timeout: VALIDATOR_TIMEOUT,
      environment: {
        ...dataApiEnvironment(data),
        [INGEST_ENV.bucket]: ingestBucket,
        [INGEST_ENV.ingestibleWorkTypes]: INGESTIBLE_WORK_TYPES.join(','),
      },
      alarmTopic: props.alarmTopic,
    });
    const fn = this.validator.function;
    grantDataApiAccess(data, fn);
    // New code never meets an old schema: the function updates only after the migrator ran.
    data.migrationTrigger.executeBefore(fn);
    // A run that fails is not retried: the batch shows `validator-error` or goes stale, and the
    // user validates again (ADR 0023). Runs that crash or time out land in the DLQ.
    this.deadLetters = new sqs.Queue(this, 'DeadLetters', {
      queueName: resourceName(stage, 'ingest-dlq'),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
      removalPolicy: stage.removalPolicy,
    });
    Validations.of(this.deadLetters).acknowledge({
      id: 'AwsSolutions-SQS3',
      reason: 'This queue is the dead-letter queue.',
    });
    fn.configureAsyncInvoke({
      retryAttempts: 0,
      onFailure: new destinations.SqsDestination(this.deadLetters),
    });
    new cloudwatch.Alarm(this, 'DeadLettersAlarm', {
      alarmName: `${resourceName(stage, 'ingest-dlq')}-not-empty`,
      alarmDescription: `Failed asynchronous ingest invocations of ${stage.prefix}`,
      metric: this.deadLetters.metricApproximateNumberOfMessagesVisible({
        period: Duration.minutes(5),
        statistic: cloudwatch.Stats.MAXIMUM,
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      actionsEnabled: stage.alarmsEnabled,
    }).addAlarmAction(new actions.SnsAction(props.alarmTopic));

    const uploadsArn = `arn:${partition}:s3:::${ingestBucket}/${BATCHES_PREFIX}*`;
    this.validator.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadBatchUploads',
        actions: ['s3:GetObject'],
        resources: [uploadsArn],
      }),
    );
    // Listing the batch prefix finds the uploaded files (and stats the sheet).
    this.validator.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ListBatchUploads',
        actions: ['s3:ListBucket'],
        resources: [`arn:${partition}:s3:::${ingestBucket}`],
        conditions: { StringLike: { 's3:prefix': [`${BATCHES_PREFIX}*`] } },
      }),
    );
    Validations.of(this.validator.role).acknowledge({
      id: `AwsSolutions-IAM5[Resource::${uploadsArn}]`,
      reason:
        'Reads any upload of any batch: keys are batches/<batch id>/..., so the grant is scoped ' +
        'to that prefix of the one ingest bucket, read-only.',
    });

    this.workflow = new IngestWorkflow(this, 'Workflow', {
      stage,
      database: data,
      buckets: {
        ingest: ingestBucket,
        masters: data.mastersBucket.literalName,
        derivatives: data.derivativesBucket.literalName,
        artifacts: data.artifactsBucket.literalName,
        media: data.mediaBucket.literalName,
      },
      alarmTopic: props.alarmTopic,
      executeAfter: data.migrationTrigger,
    });

    // The batch's start creates works and finalize records file sets: both commit outbox rows
    // and nudge the relay (Api stack, by name; S11a, ADR 0039).
    for (const writer of ['batch', 'finalize']) {
      const step = this.workflow.functions[writer];
      if (step === undefined) throw new Error(`The ingest workflow has no ${writer} function.`);
      enableRelayNudge(step, stage);
    }

    new CfnOutput(this, 'ValidatorFunctionName', { value: fn.functionName });
    new CfnOutput(this, 'IngestStateMachineArn', {
      value: this.workflow.stateMachine.stateMachineArn,
    });
    new CfnOutput(this, 'IngestDeadLetterQueueUrl', { value: this.deadLetters.queueUrl });
  }
}
