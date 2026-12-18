import { Duration, Stack, Validations, type CfnElement } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import type * as sns from 'aws-cdk-lib/aws-sns';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import type * as triggers from 'aws-cdk-lib/triggers';
import { Construct } from 'constructs';
import { join } from 'node:path';
import { MASTER_PREFIX, TRANSCRIPT_PREFIX } from '../../../packages/iiif-image/src/pairtree.js';
import { resourceName, type StageConfig } from '../stages.js';
import { CdlFunction, REPO_ROOT } from './cdl-function.js';
import { dataApiEnvironment, grantDataApiAccess, type DataApiDatabase } from './data-api-access.js';
import { enableRelayNudge, EVENT_SOURCE } from './outbox-events.js';

/** Values match `TRANSCRIBE_ENV` and `TRANSCRIBE_DEFAULT_LANGUAGE` in `@cdl/events`. */
export const TRANSCRIBE_ENV = {
  mastersBucket: 'CDL_MASTERS_BUCKET',
  transcriptsBucket: 'CDL_DERIVATIVES_BUCKET',
  jobPrefix: 'CDL_TRANSCRIBE_JOB_PREFIX',
  language: 'CDL_TRANSCRIBE_LANGUAGE',
} as const;
export const TRANSCRIBE_DEFAULT_LANGUAGE = 'en-US';

/** The media kinds that start a TranscribeFileSet execution (finalize puts it in the event). */
export const TRANSCRIBED_MEDIA_KINDS = ['video', 'audio'] as const;

/** Transcribe reports no completion to Step Functions (no `.sync`): the workflow polls. */
export const TRANSCRIBE_POLL_INTERVAL = Duration.seconds(60);
/** Longer than any job should take (Transcribe's longest input is hours, not a day). */
export const TRANSCRIBE_WORKFLOW_TIMEOUT = Duration.hours(24);

const STATE_MACHINE_NAME = 'transcribe-file-set';

export function transcribeStateMachineName(stage: StageConfig): string {
  return resourceName(stage, STATE_MACHINE_NAME);
}

export interface TranscribeWorkflowProps {
  readonly stage: StageConfig;
  readonly database: DataApiDatabase;
  readonly eventBus: events.EventBus;
  readonly alarmTopic: sns.ITopic;
  /** Bucket names (deterministic, so the policies are literal ARNs). */
  readonly buckets: { readonly masters: string; readonly derivatives: string };
  /** The migrator Trigger: the functions update only after it ran. */
  readonly executeAfter: triggers.Trigger;
  /** The language Transcribe is asked for; the stage default `en-US`. */
  readonly language?: string;
}

/**
 * TranscribeFileSet (S2; design report §2.2, §3.5, §4): `file-set-added` events of video and
 * audio file sets (the bus rule filters on the event's `mediaKind`, so images never start an
 * execution) start a Standard state machine:
 *
 *   Check (Lambda: the batch's option and the policy; records the pending transcript)
 *     → skip: done, `{ decision, reason }` is the output, no Transcribe call
 *     → StartTranscriptionJob (SDK integration, VTT subtitles, a name of ids and hashes;
 *       `LimitExceededException` retried with backoff; an existing job of that name is polled)
 *     → Wait 60 s → GetTranscriptionJob → Choice (repeat until COMPLETED or FAILED)
 *     → Collect (Lambda: windows, transcript, outbox `transcript-updated`, nudge)
 *   any failure → RecordFailure (the transcript is marked failed) → Fail, which the
 *   failed-execution alarm reports.
 *
 * Transcribe reads the master from the masters bucket and writes its JSON and VTT under
 * `transcripts/` of the derivatives bucket, with the state machine's credentials.
 */
export class TranscribeWorkflow extends Construct {
  readonly stateMachine: sfn.StateMachine;
  readonly check: CdlFunction;
  readonly collect: CdlFunction;
  readonly rule: events.Rule;

  constructor(scope: Construct, id: string, props: TranscribeWorkflowProps) {
    super(scope, id);
    const { stage, database, buckets } = props;
    const stack = Stack.of(this);
    const { partition, region, account } = stack;
    const masters = `arn:${partition}:s3:::${buckets.masters}/${MASTER_PREFIX}*`;
    const transcripts = `arn:${partition}:s3:::${buckets.derivatives}/${TRANSCRIPT_PREFIX}*`;
    const jobPrefix = stage.prefix;
    const jobs = `arn:${partition}:transcribe:${region}:${account}:transcription-job/${jobPrefix}-*`;

    const make = (
      fnId: string,
      name: string,
      entry: string,
      description: string,
      environment: Record<string, string>,
    ) => {
      const fn = new CdlFunction(this, fnId, {
        stage,
        name,
        description,
        entry: join(REPO_ROOT, 'packages/events/src/lambda', entry),
        memorySize: 512,
        timeout: Duration.minutes(2),
        environment: { ...dataApiEnvironment(database), ...environment },
        alarmTopic: props.alarmTopic,
      });
      grantDataApiAccess(database, fn.function);
      props.executeAfter.executeBefore(fn.function);
      return fn;
    };
    this.check = make(
      'CheckFunction',
      'transcribe-check',
      'transcribe-check.ts',
      `Decides whether to transcribe file sets of ${stage.prefix}`,
      {
        [TRANSCRIBE_ENV.mastersBucket]: buckets.masters,
        [TRANSCRIBE_ENV.transcriptsBucket]: buckets.derivatives,
        [TRANSCRIBE_ENV.jobPrefix]: jobPrefix,
        [TRANSCRIBE_ENV.language]: props.language ?? TRANSCRIBE_DEFAULT_LANGUAGE,
      },
    );
    this.collect = make(
      'CollectFunction',
      'transcribe-collect',
      'transcribe-collect.ts',
      `Stores transcripts and their windows of ${stage.prefix}`,
      {},
    );
    this.collect.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadTranscripts',
        actions: ['s3:GetObject'],
        resources: [transcripts],
      }),
    );
    Validations.of(this.collect.role).acknowledge({
      id: `AwsSolutions-IAM5[Resource::${transcripts}]`,
      reason:
        'Reads the Transcribe output of any file set: keys start with file-set pairtrees, so ' +
        'the grant is one prefix of the stage derivatives bucket, read-only.',
    });
    enableRelayNudge(this.collect, stage);

    this.stateMachine = this.buildStateMachine(stage, props.alarmTopic, jobs);
    const role = this.stateMachine.role;
    // Transcribe reads the media and writes its output with the caller's permissions.
    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'TranscribeReadsMasters',
        actions: ['s3:GetObject'],
        resources: [masters],
      }),
    );
    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'TranscribeWritesTranscripts',
        actions: ['s3:PutObject'],
        resources: [transcripts],
      }),
    );
    const logicalId = (construct: Construct) =>
      stack.getLogicalId(construct.node.defaultChild as CfnElement);
    Validations.of(this.stateMachine).acknowledge(
      {
        id: `AwsSolutions-IAM5[Resource::${masters}]`,
        reason:
          'Transcribe reads the master of any file set with this role: keys start with ' +
          'file-set pairtrees, so the grant is one prefix of the masters bucket, read-only.',
      },
      {
        id: `AwsSolutions-IAM5[Resource::${transcripts}]`,
        reason:
          'Transcribe writes the JSON and VTT of any file set with this role: one prefix of ' +
          'the stage derivatives bucket.',
      },
      {
        id: `AwsSolutions-IAM5[Resource::${jobs}]`,
        reason:
          'Starts and reads Transcribe jobs of this stage only: every job name starts with ' +
          `${jobPrefix}- and then the file set id.`,
      },
      {
        id: 'AwsSolutions-IAM5[Resource::*]',
        reason:
          'Step Functions log delivery and X-Ray (logs:CreateLogDelivery and friends, ' +
          'xray:PutTraceSegments) support no resource-level permissions.',
      },
      ...[this.check, this.collect].map((fn) => ({
        id: `AwsSolutions-IAM5[Resource::<${logicalId(fn.function)}.Arn>:*]`,
        reason: 'Invokes the step function by version or alias too (CDK grants `<function>:*`).',
      })),
    );

    this.rule = new events.Rule(this, 'AudioVisualFileSetAdded', {
      ruleName: resourceName(stage, 'transcribe-file-set'),
      description: `Finished video and audio file sets of ${stage.prefix} to TranscribeFileSet`,
      eventBus: props.eventBus,
      eventPattern: {
        source: [EVENT_SOURCE],
        detailType: ['work.changed'],
        detail: { change: ['file-set-added'], mediaKind: [...TRANSCRIBED_MEDIA_KINDS] },
      },
      targets: [
        new targets.SfnStateMachine(this.stateMachine, {
          retryAttempts: 8,
          maxEventAge: Duration.hours(6),
        }),
      ],
    });
  }

  private buildStateMachine(
    stage: StageConfig,
    alarmTopic: sns.ITopic,
    jobs: string,
  ): sfn.StateMachine {
    /** Lambda steps: Aurora may be resuming and the Data API throttling, so retried with backoff. */
    const invoke = (stateId: string, fn: CdlFunction, props: Partial<tasks.LambdaInvokeProps>) => {
      const task = new tasks.LambdaInvoke(this, stateId, {
        lambdaFunction: fn.function,
        payloadResponseOnly: true,
        retryOnServiceExceptions: true,
        ...props,
      });
      task.addRetry({
        errors: [sfn.Errors.ALL],
        interval: Duration.seconds(5),
        backoffRate: 2,
        maxAttempts: 3,
        jitterStrategy: sfn.JitterType.FULL,
      });
      return task;
    };
    /** Transcribe's throttling: 25 starts a second and 250 jobs at once per account. */
    const throttled = <T extends sfn.TaskStateBase>(task: T): T => {
      task.addRetry({
        errors: ['Transcribe.LimitExceededException'],
        interval: Duration.seconds(10),
        backoffRate: 2,
        maxAttempts: 10,
        maxDelay: Duration.minutes(5),
        jitterStrategy: sfn.JitterType.FULL,
      });
      task.addRetry({
        errors: ['Transcribe.InternalFailureException'],
        interval: Duration.seconds(5),
        backoffRate: 2,
        maxAttempts: 3,
        jitterStrategy: sfn.JitterType.FULL,
      });
      return task;
    };

    const failed = new sfn.Fail(this, 'TranscriptionFailed', {
      comment: 'The transcript is marked failed; the failed-execution alarm reports it.',
    });
    const recordFailure = invoke('RecordFailure', this.collect, {
      comment: 'Marks the transcript failed with the job’s reason or the step’s error.',
      payload: sfn.TaskInput.fromObject({
        action: 'fail',
        check: sfn.JsonPath.objectAt('$.check'),
        state: sfn.JsonPath.entirePayload,
      }),
      resultPath: '$.recorded',
    }).next(failed);

    const collect = invoke('Collect', this.collect, {
      comment: 'Windows, transcript and outbox transcript-updated in one transaction; nudge.',
      payload: sfn.TaskInput.fromObject({
        action: 'collect',
        check: sfn.JsonPath.objectAt('$.check'),
      }),
      resultPath: '$.collected',
    });
    collect.addCatch(recordFailure, { errors: [sfn.Errors.ALL], resultPath: '$.error' });
    collect.next(new sfn.Succeed(this, 'Transcribed'));

    const wait = new sfn.Wait(this, 'WaitForJob', {
      time: sfn.WaitTime.duration(TRANSCRIBE_POLL_INTERVAL),
    });
    const getJob = throttled(
      new tasks.CallAwsService(this, 'GetTranscriptionJob', {
        comment: 'Reads the job’s status.',
        service: 'transcribe',
        action: 'getTranscriptionJob',
        parameters: { TranscriptionJobName: sfn.JsonPath.stringAt('$.check.jobName') },
        iamResources: [jobs],
        iamAction: 'transcribe:GetTranscriptionJob',
        resultSelector: {
          status: sfn.JsonPath.stringAt('$.TranscriptionJob.TranscriptionJobStatus'),
          details: sfn.JsonPath.objectAt('$.TranscriptionJob'),
        },
        resultPath: '$.job',
      }),
    );
    getJob.addCatch(recordFailure, { errors: [sfn.Errors.ALL], resultPath: '$.error' });
    wait
      .next(getJob)
      .next(
        new sfn.Choice(this, 'JobDone', { comment: 'QUEUED and IN_PROGRESS wait again.' })
          .when(sfn.Condition.stringEquals('$.job.status', 'COMPLETED'), collect)
          .when(sfn.Condition.stringEquals('$.job.status', 'FAILED'), recordFailure)
          .otherwise(wait),
      );

    const start = throttled(
      new tasks.CallAwsService(this, 'StartTranscriptionJob', {
        comment: 'Batch transcription of the master, with WebVTT subtitles in the same job.',
        service: 'transcribe',
        action: 'startTranscriptionJob',
        parameters: {
          TranscriptionJobName: sfn.JsonPath.stringAt('$.check.jobName'),
          LanguageCode: sfn.JsonPath.stringAt('$.check.languageCode'),
          MediaFormat: sfn.JsonPath.stringAt('$.check.mediaFormat'),
          Media: { MediaFileUri: sfn.JsonPath.stringAt('$.check.mediaUri') },
          OutputBucketName: sfn.JsonPath.stringAt('$.check.outputBucket'),
          OutputKey: sfn.JsonPath.stringAt('$.check.outputKey'),
          Subtitles: { Formats: ['vtt'], OutputStartIndex: 1 },
        },
        iamResources: [jobs],
        iamAction: 'transcribe:StartTranscriptionJob',
        resultPath: sfn.JsonPath.DISCARD,
      }),
    );
    // A job of this name exists (a replayed event while it runs, or after it ran): poll it.
    start.addCatch(wait, {
      errors: ['Transcribe.ConflictException'],
      resultPath: sfn.JsonPath.DISCARD,
    });
    start.addCatch(recordFailure, { errors: [sfn.Errors.ALL], resultPath: '$.error' });
    start.next(wait);

    const check = invoke('Check', this.check, {
      comment: 'Reads the file set, its batch and transcripts: a job to start, or why not.',
      payload: sfn.TaskInput.fromObject({ input: sfn.JsonPath.entirePayload }),
      resultPath: '$.check',
    });
    const definition = check.next(
      new sfn.Choice(this, 'ShouldTranscribe')
        .when(sfn.Condition.stringEquals('$.check.decision', 'transcribe'), start)
        .otherwise(new sfn.Succeed(this, 'Skipped', { outputPath: '$.check' })),
    );

    const logGroup = new logs.LogGroup(this, 'Logs', {
      logGroupName: `/${stage.prefix}/states/${STATE_MACHINE_NAME}`,
      retention: stage.logRetention,
      removalPolicy: stage.removalPolicy,
    });
    const stateMachine = new sfn.StateMachine(this, 'StateMachine', {
      stateMachineName: transcribeStateMachineName(stage),
      comment: `TranscribeFileSet of ${stage.prefix} (S2)`,
      stateMachineType: sfn.StateMachineType.STANDARD,
      definitionBody: sfn.DefinitionBody.fromChainable(definition),
      timeout: TRANSCRIBE_WORKFLOW_TIMEOUT,
      logs: {
        destination: logGroup,
        level: stage.stepFunctionsLogLevel === 'ALL' ? sfn.LogLevel.ALL : sfn.LogLevel.ERROR,
        includeExecutionData: true,
      },
      tracingEnabled: true,
      removalPolicy: stage.removalPolicy,
    });
    if (stage.stepFunctionsLogLevel !== 'ALL') {
      Validations.of(stateMachine).acknowledge({
        id: 'AwsSolutions-SF1',
        reason:
          'Build plan §6.9: demo logs Step Functions at ERROR (30 days); dev and test log ALL. ' +
          'Execution history keeps every event for 90 days either way.',
      });
    }

    const alarm = new cloudwatch.Alarm(this, 'Failures', {
      alarmName: `${transcribeStateMachineName(stage)}-failures`,
      alarmDescription: `TranscribeFileSet executions of ${stage.prefix} failed or timed out`,
      metric: new cloudwatch.MathExpression({
        expression: 'failed + timedOut',
        usingMetrics: {
          failed: stateMachine.metricFailed({ statistic: cloudwatch.Stats.SUM }),
          timedOut: stateMachine.metricTimedOut({ statistic: cloudwatch.Stats.SUM }),
        },
        period: Duration.minutes(5),
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      actionsEnabled: stage.alarmsEnabled,
    });
    alarm.addAlarmAction(new actions.SnsAction(alarmTopic));
    return stateMachine;
  }
}
