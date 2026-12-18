import { Duration, Stack, Validations } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as destinations from 'aws-cdk-lib/aws-lambda-destinations';
import type * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type * as triggers from 'aws-cdk-lib/triggers';
import { Construct } from 'constructs';
import { join } from 'node:path';
import { resourceName, type StageConfig } from '../stages.js';
import { CdlFunction, REPO_ROOT } from './cdl-function.js';
import { dataApiEnvironment, grantDataApiAccess, type DataApiDatabase } from './data-api-access.js';

/** Key prefixes of `@cdl/metadata-jobs/layout`: import sheets (ingest), exports (artifacts). */
export const IMPORTS_PREFIX = 'imports/';
export const EXPORTS_PREFIX = 'exports/';

/** Variable names match `METADATA_JOBS_ENV` in `@cdl/metadata-jobs`. */
export const METADATA_JOBS_ENV = {
  jobsFunction: 'CDL_METADATA_JOBS_FUNCTION',
  ingestBucket: 'CDL_INGEST_BUCKET',
  artifactsBucket: 'CDL_ARTIFACTS_BUCKET',
} as const;

const NAME = 'metadata-jobs';

/** The function's name; deterministic so the Admin API's invoke grant can name it literally. */
export function metadataJobsFunctionName(stage: StageConfig): string {
  return resourceName(stage, NAME);
}

/**
 * Build plan §6.4 "export/import jobs": 2 GB for up to 15 minutes, the Lambda maximum. Queued
 * invocations older than 15 minutes are dropped to the DLQ, so a job that has not reported for
 * 16 minutes is dead for certain (`JOB_STALE_AFTER_SECONDS` in `@cdl/db`).
 */
export const METADATA_JOBS_TIMEOUT = Duration.minutes(15);
export const METADATA_JOBS_MAX_EVENT_AGE = Duration.minutes(15);

export interface MetadataJobsProps {
  readonly stage: StageConfig;
  readonly database: DataApiDatabase;
  /** Literal bucket names: the import sheets' (ingest) and the exports' (artifacts). */
  readonly ingestBucket: string;
  readonly artifactsBucket: string;
  readonly alarmTopic: sns.ITopic;
  /** The migrator Trigger: the function updates only after it ran. */
  readonly executeAfter: triggers.Trigger;
}

/**
 * The metadata-jobs function (slice S9, ADR 0027): CSV and MODS zip exports and CSV metadata
 * re-imports, invoked asynchronously by the Admin API without retries; failed invocations go to
 * an encrypted dead-letter queue with an alarm, as the ingest validator's do (ADR 0025).
 */
export class MetadataJobs extends Construct {
  readonly function: CdlFunction;
  readonly deadLetters: sqs.Queue;

  constructor(scope: Construct, id: string, props: MetadataJobsProps) {
    super(scope, id);
    const { stage, ingestBucket, artifactsBucket } = props;
    const partition = Stack.of(this).partition;

    this.function = new CdlFunction(this, 'Function', {
      stage,
      name: NAME,
      description: `CSV and MODS exports and CSV metadata re-imports of ${stage.prefix}`,
      entry: join(REPO_ROOT, 'packages/metadata-jobs/src/lambda.ts'),
      memorySize: 2048,
      timeout: METADATA_JOBS_TIMEOUT,
      environment: {
        ...dataApiEnvironment(props.database),
        [METADATA_JOBS_ENV.ingestBucket]: ingestBucket,
        [METADATA_JOBS_ENV.artifactsBucket]: artifactsBucket,
      },
      alarmTopic: props.alarmTopic,
    });
    const fn = this.function.function;
    grantDataApiAccess(props.database, fn);
    props.executeAfter.executeBefore(fn);

    this.deadLetters = new sqs.Queue(this, 'DeadLetters', {
      queueName: resourceName(stage, 'metadata-jobs-dlq'),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
      removalPolicy: stage.removalPolicy,
    });
    Validations.of(this.deadLetters).acknowledge({
      id: 'AwsSolutions-SQS3',
      reason: 'This queue is the dead-letter queue.',
    });
    // A job that fails is recorded on its export or import; staff start a new one.
    fn.configureAsyncInvoke({
      retryAttempts: 0,
      maxEventAge: METADATA_JOBS_MAX_EVENT_AGE,
      onFailure: new destinations.SqsDestination(this.deadLetters),
    });
    new cloudwatch.Alarm(this, 'DeadLettersAlarm', {
      alarmName: `${resourceName(stage, 'metadata-jobs-dlq')}-not-empty`,
      alarmDescription: `Failed export or import jobs of ${stage.prefix}`,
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

    const sheetsArn = `arn:${partition}:s3:::${ingestBucket}/${IMPORTS_PREFIX}*`;
    const exportsArn = `arn:${partition}:s3:::${artifactsBucket}/${EXPORTS_PREFIX}*`;
    const role = this.function.role;
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadImportSheets',
        actions: ['s3:GetObject'],
        resources: [sheetsArn],
      }),
    );
    // Listing the exact key tells a missing sheet (no listing entry) from a forbidden one.
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ListImportSheets',
        actions: ['s3:ListBucket'],
        resources: [`arn:${partition}:s3:::${ingestBucket}`],
        conditions: { StringLike: { 's3:prefix': [`${IMPORTS_PREFIX}*`] } },
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'WriteExports',
        // PutObject covers single and multipart uploads; abort discards an unfinished one.
        actions: ['s3:PutObject', 's3:AbortMultipartUpload'],
        resources: [exportsArn],
      }),
    );
    for (const [arn, reason] of [
      [sheetsArn, 'Reads any import sheet: keys are imports/<import id>/sheet.csv, read-only.'],
      [exportsArn, 'Writes any export: keys are exports/<export id>/<file name>.'],
    ] as const) {
      Validations.of(role).acknowledge({ id: `AwsSolutions-IAM5[Resource::${arn}]`, reason });
    }
  }
}
