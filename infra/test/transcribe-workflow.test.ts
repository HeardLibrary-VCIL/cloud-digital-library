import { describe, expect, it } from 'vitest';
import * as layout from '../../packages/events/src/layout.js';
import { TRANSCRIPT_NOVA_MME } from '../lib/constructs/outbox-events.js';
import {
  TRANSCRIBE_DEFAULT_LANGUAGE,
  TRANSCRIBE_ENV,
} from '../lib/constructs/transcribe-workflow.js';
import { resourcesOf, synthStage, type CfnResourceJson } from './helpers.js';

/** TranscribeFileSet (S2) in the Api stack, and the content embedder's transcript rule. */

interface Statement {
  Sid?: string;
  Action: string | string[];
  Resource: unknown;
}

const synthesized = synthStage('dev-x');
const resources = resourcesOf(synthesized.templates.api);
const ofType = (type: string) => resources.filter(([, r]) => r.Type === type);
const MASTERS = 'arn:aws:s3:::cdl-dev-x-masters-123456789012/masters/*';
const TRANSCRIPTS = 'arn:aws:s3:::cdl-dev-x-derivatives-123456789012/transcripts/*';
const JOBS = 'arn:aws:transcribe:us-east-1:123456789012:transcription-job/cdl-dev-x-*';

function named(type: string, key: string, name: string): [string, CfnResourceJson] {
  const found = ofType(type).find(([, r]) => r.Properties?.[key] === name);
  if (found === undefined) throw new Error(`no ${type} ${name}`);
  return found;
}

function statementsOfRole(roleId: string): Statement[] {
  const policy = ofType('AWS::IAM::Policy').find(
    ([, r]) => JSON.stringify(r.Properties?.['Roles']) === JSON.stringify([{ Ref: roleId }]),
  );
  return (policy?.[1].Properties?.['PolicyDocument'] as { Statement: Statement[] }).Statement;
}

function statementsOfFunction(name: string): Statement[] {
  const [, fn] = named('AWS::Lambda::Function', 'FunctionName', name);
  return statementsOfRole((fn.Properties?.['Role'] as { 'Fn::GetAtt': [string] })['Fn::GetAtt'][0]);
}

const bySid = (statements: Statement[]): Record<string, unknown> =>
  Object.fromEntries(
    statements.flatMap((s) => (s.Sid === undefined ? [] : [[s.Sid, [s.Action, s.Resource]]])),
  );
const actionsOf = (statements: Statement[]) =>
  statements.flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action])).sort();

const [smId, sm] = named(
  'AWS::StepFunctions::StateMachine',
  'StateMachineName',
  'cdl-dev-x-transcribe-file-set',
);
const smRole = (sm.Properties?.['RoleArn'] as { 'Fn::GetAtt': [string] })['Fn::GetAtt'][0];
const definition = JSON.parse(
  (sm.Properties?.['DefinitionString'] as { 'Fn::Join': [string, unknown[]] })['Fn::Join'][1]
    .map((part) => (typeof part === 'string' ? part : 'x'))
    .join(''),
) as { StartAt: string; TimeoutSeconds: number; States: Record<string, Record<string, unknown>> };

describe('names shared with @cdl/events', () => {
  it('agree on the variables, the default language and the transcript model', () => {
    expect(TRANSCRIBE_ENV).toEqual(layout.TRANSCRIBE_ENV);
    expect(TRANSCRIBE_DEFAULT_LANGUAGE).toBe(layout.TRANSCRIBE_DEFAULT_LANGUAGE);
    expect(TRANSCRIPT_NOVA_MME).toEqual(layout.TRANSCRIPT_NOVA_MME);
  });
});

describe('Api stack: TranscribeFileSet (S2)', () => {
  it('starts only on file-set-added events of video and audio file sets', () => {
    const [, rule] = named('AWS::Events::Rule', 'Name', 'cdl-dev-x-transcribe-file-set');
    expect(rule.Properties?.['EventPattern']).toEqual({
      source: ['cdl.db'],
      'detail-type': ['work.changed'],
      detail: { change: ['file-set-added'], mediaKind: ['video', 'audio'] },
    });
    const [target] = rule.Properties?.['Targets'] as Record<string, unknown>[];
    expect(target).toMatchObject({
      Arn: { Ref: smId },
      RetryPolicy: { MaximumRetryAttempts: 8, MaximumEventAgeInSeconds: 21_600 },
    });
  });

  it('is a Standard state machine: Check, Start, a 60 s poll, Collect, with a timeout', () => {
    expect(sm.Properties?.['StateMachineType']).toBe('STANDARD');
    expect(definition.StartAt).toBe('Check');
    expect(definition.TimeoutSeconds).toBe(86_400);
    const { States } = definition;
    expect(States['ShouldTranscribe']).toMatchObject({
      Type: 'Choice',
      Choices: [
        { Variable: '$.check.decision', StringEquals: 'transcribe', Next: 'StartTranscriptionJob' },
      ],
      Default: 'Skipped',
    });
    expect(States['WaitForJob']).toEqual({
      Type: 'Wait',
      Seconds: 60,
      Next: 'GetTranscriptionJob',
    });
    expect(States['JobDone']).toMatchObject({
      Choices: [
        { Variable: '$.job.status', StringEquals: 'COMPLETED', Next: 'Collect' },
        { Variable: '$.job.status', StringEquals: 'FAILED', Next: 'RecordFailure' },
      ],
      Default: 'WaitForJob',
    });
    expect(States['RecordFailure']?.['Next']).toBe('TranscriptionFailed');
    expect(States['TranscriptionFailed']?.['Type']).toBe('Fail');
  });

  it('asks Transcribe for VTT subtitles and retries its throttling with backoff', () => {
    const start = definition.States['StartTranscriptionJob'] ?? {};
    expect(start['Resource']).toMatch(/:states:::aws-sdk:transcribe:startTranscriptionJob$/);
    expect(start['Parameters']).toEqual({
      'TranscriptionJobName.$': '$.check.jobName',
      'LanguageCode.$': '$.check.languageCode',
      'MediaFormat.$': '$.check.mediaFormat',
      Media: { 'MediaFileUri.$': '$.check.mediaUri' },
      'OutputBucketName.$': '$.check.outputBucket',
      'OutputKey.$': '$.check.outputKey',
      Subtitles: { Formats: ['vtt'], OutputStartIndex: 1 },
    });
    for (const state of ['StartTranscriptionJob', 'GetTranscriptionJob']) {
      expect(definition.States[state]?.['Retry']).toContainEqual({
        ErrorEquals: ['Transcribe.LimitExceededException'],
        IntervalSeconds: 10,
        MaxAttempts: 10,
        BackoffRate: 2,
        MaxDelaySeconds: 300,
        JitterStrategy: 'FULL',
      });
    }
    // A job of the same name exists (a replay): poll it rather than fail.
    expect(start['Catch']).toEqual([
      { ErrorEquals: ['Transcribe.ConflictException'], ResultPath: null, Next: 'WaitForJob' },
      { ErrorEquals: ['States.ALL'], ResultPath: '$.error', Next: 'RecordFailure' },
    ]);
  });

  it('may start and read this stage’s jobs, read masters and write transcripts, nothing more', () => {
    const statements = statementsOfRole(smRole);
    expect(bySid(statements)).toEqual({
      TranscribeReadsMasters: ['s3:GetObject', MASTERS],
      TranscribeWritesTranscripts: ['s3:PutObject', TRANSCRIPTS],
    });
    const transcribe = statements.find((s) => JSON.stringify(s.Action).includes('transcribe:'));
    expect(transcribe).toMatchObject({
      Action: ['transcribe:GetTranscriptionJob', 'transcribe:StartTranscriptionJob'],
      Resource: JOBS,
    });
    expect(actionsOf(statements).filter((a) => !/^(logs|xray):/.test(a))).toEqual([
      'lambda:InvokeFunction',
      's3:GetObject',
      's3:PutObject',
      'transcribe:GetTranscriptionJob',
      'transcribe:StartTranscriptionJob',
    ]);
  });

  it('lets Check use only the Data API, and Collect read transcripts and nudge the relay', () => {
    const DATA = [
      'rds-data:BatchExecuteStatement',
      'rds-data:BeginTransaction',
      'rds-data:CommitTransaction',
      'rds-data:ExecuteStatement',
      'rds-data:RollbackTransaction',
      'secretsmanager:DescribeSecret',
      'secretsmanager:GetSecretValue',
      'xray:PutTelemetryRecords',
      'xray:PutTraceSegments',
    ];
    expect(actionsOf(statementsOfFunction('cdl-dev-x-transcribe-check'))).toEqual(DATA);
    const collect = statementsOfFunction('cdl-dev-x-transcribe-collect');
    expect(bySid(collect)).toEqual({
      ReadTranscripts: ['s3:GetObject', TRANSCRIPTS],
      NudgeOutboxRelay: [
        'lambda:InvokeFunction',
        'arn:aws:lambda:us-east-1:123456789012:function:cdl-dev-x-outbox-relay',
      ],
    });
    expect(actionsOf(collect)).toEqual([...DATA, 'lambda:InvokeFunction', 's3:GetObject'].sort());
    const [, check] = named('AWS::Lambda::Function', 'FunctionName', 'cdl-dev-x-transcribe-check');
    expect(
      (check.Properties?.['Environment'] as { Variables: Record<string, unknown> }).Variables,
    ).toMatchObject({
      CDL_MASTERS_BUCKET: 'cdl-dev-x-masters-123456789012',
      CDL_DERIVATIVES_BUCKET: 'cdl-dev-x-derivatives-123456789012',
      CDL_TRANSCRIBE_JOB_PREFIX: 'cdl-dev-x',
      CDL_TRANSCRIBE_LANGUAGE: 'en-US',
    });
  });

  it('alarms on a failed or timed-out execution', () => {
    const [, alarm] = named(
      'AWS::CloudWatch::Alarm',
      'AlarmName',
      'cdl-dev-x-transcribe-file-set-failures',
    );
    expect(alarm.Properties).toMatchObject({
      Threshold: 1,
      EvaluationPeriods: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
    });
    const metrics = alarm.Properties?.['Metrics'] as {
      Expression?: string;
      MetricStat?: { Metric: { MetricName: string; Dimensions: unknown[] } };
    }[];
    expect(metrics.find((m) => m.Expression)?.Expression).toBe('failed + timedOut');
    expect(metrics.flatMap((m) => (m.MetricStat ? [m.MetricStat.Metric.MetricName] : []))).toEqual([
      'ExecutionsFailed',
      'ExecutionsTimedOut',
    ]);
    expect(alarm.Properties?.['AlarmActions']).toHaveLength(1);
  });
});

describe('Api stack: content embedder on transcripts (S2)', () => {
  it('queues transcript-updated events on its own queue, beside file-set-added', () => {
    const [, files] = named('AWS::Events::Rule', 'Name', 'cdl-dev-x-content-embedder');
    const [, transcripts] = named(
      'AWS::Events::Rule',
      'Name',
      'cdl-dev-x-content-embedder-transcripts',
    );
    expect(transcripts.Properties?.['EventPattern']).toEqual({
      source: ['cdl.db'],
      'detail-type': ['work.changed'],
      detail: { change: ['transcript-updated'] },
    });
    // The image rule is unchanged, and both reach the same queue.
    expect(files.Properties?.['EventPattern']).toEqual({
      source: ['cdl.db'],
      'detail-type': ['work.changed'],
      detail: { change: ['file-set-added'] },
    });
    const arn = (rule: CfnResourceJson) =>
      (rule.Properties?.['Targets'] as { Arn: unknown }[])[0]?.Arn;
    expect(arn(transcripts)).toEqual(arn(files));
  });

  it('writes 1,024-d transcript rows beside the 3,072-d image rows and may continue on its queue', () => {
    const [, fn] = named('AWS::Lambda::Function', 'FunctionName', 'cdl-dev-x-content-embedder');
    expect(
      (fn.Properties?.['Environment'] as { Variables: Record<string, unknown> }).Variables,
    ).toMatchObject({
      CDL_EMBEDDING_MODEL: 'nova-mme-3072',
      CDL_TRANSCRIPT_EMBEDDING_MODEL: 'nova-mme-1024',
      CDL_EMBEDDER_QUEUE_URL: { Ref: expect.stringMatching(/^ContentEmbedderQueue/) as unknown },
    });
    const statements = statementsOfFunction('cdl-dev-x-content-embedder');
    // The same model ARN serves both sizes: no new Bedrock grant.
    expect(statements.filter((s) => JSON.stringify(s.Action).includes('bedrock:'))).toHaveLength(1);
    expect(actionsOf(statements)).toContain('sqs:SendMessage');
  });
});
