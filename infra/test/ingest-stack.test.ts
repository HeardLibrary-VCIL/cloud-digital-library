import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { VALIDATION_STALE_AFTER_SECONDS } from '../../packages/db/src/batches.js';
import * as layout from '../../packages/ingest/src/layout.js';
import { BATCHES_PREFIX, INGEST_ENV, VALIDATOR_TIMEOUT } from '../lib/stacks/ingest-stack.js';
import { resourcesOf, synthStage } from './helpers.js';

interface Statement {
  Sid?: string;
  Action: string | string[];
  Resource: unknown;
  Condition?: unknown;
}

describe('Ingest stack: batch validator (S5a)', () => {
  const synthesized = synthStage('dev-x');
  const ingest = synthesized.templates.ingest;
  const resources = resourcesOf(ingest);

  /** The statements of the inline policy of the function whose logical ID contains `id`. */
  function policyOf(id: string): Statement[] {
    const fn = resources.find(
      ([logicalId, r]) =>
        r.Type === 'AWS::Lambda::Function' &&
        logicalId.includes(id) &&
        !logicalId.includes('Provider'),
    );
    const role = (fn?.[1].Properties?.['Role'] as { 'Fn::GetAtt': [string] })['Fn::GetAtt'][0];
    const policy = resources.find(
      ([, r]) =>
        r.Type === 'AWS::IAM::Policy' &&
        JSON.stringify(r.Properties?.['Roles']) === JSON.stringify([{ Ref: role }]),
    );
    return (policy?.[1].Properties?.['PolicyDocument'] as { Statement: Statement[] }).Statement;
  }

  it('agrees with @cdl/ingest and @cdl/db on names, prefix and timing', () => {
    expect(INGEST_ENV).toEqual(layout.INGEST_ENV);
    expect(BATCHES_PREFIX).toBe(layout.BATCHES_PREFIX);
    // A run that hit the timeout is stale before anyone may start another one.
    expect(VALIDATOR_TIMEOUT.toSeconds()).toBeLessThan(VALIDATION_STALE_AFTER_SECONDS);
  });

  it('runs ingest-validate as a standard CdlFunction sized per the plan (1 GB, 5 min)', () => {
    ingest.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'cdl-dev-x-ingest-validate',
      Runtime: 'nodejs24.x',
      Architectures: ['arm64'],
      MemorySize: 1024,
      Timeout: 300,
      TracingConfig: { Mode: 'Active' },
      Environment: {
        Variables: Match.objectLike({
          CDL_INGEST_BUCKET: 'cdl-dev-x-ingest-123456789012',
          CDL_DB_CLUSTER_ARN: Match.anyValue(),
          CDL_DB_SECRET_ARN: Match.anyValue(),
          CDL_DB_NAME: 'cdl',
        }),
      },
    });
    ingest.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: '/cdl-dev-x/lambda/ingest-validate',
      RetentionInDays: 14,
    });
    ingest.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'cdl-dev-x-ingest-validate-errors',
    });
  });

  it('does not retry failed asynchronous runs', () => {
    ingest.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
      MaximumRetryAttempts: 0,
      Qualifier: '$LATEST',
    });
  });

  it('may read batch uploads, use the Data API, report crashes to its DLQ and nothing else', () => {
    const statements = policyOf('ValidateFunction');
    expect(statements.flatMap((s) => s.Action).sort()).toEqual(
      [
        'rds-data:BatchExecuteStatement',
        'rds-data:BeginTransaction',
        'rds-data:CommitTransaction',
        'rds-data:ExecuteStatement',
        'rds-data:RollbackTransaction',
        's3:GetObject',
        's3:ListBucket',
        'secretsmanager:DescribeSecret',
        'secretsmanager:GetSecretValue',
        'sqs:GetQueueAttributes',
        'sqs:GetQueueUrl',
        'sqs:SendMessage',
        'xray:PutTelemetryRecords',
        'xray:PutTraceSegments',
      ].sort(),
    );
    expect(statements.find((s) => s.Sid === 'ReadBatchUploads')?.Resource).toBe(
      'arn:aws:s3:::cdl-dev-x-ingest-123456789012/batches/*',
    );
    expect(statements.find((s) => s.Sid === 'ListBatchUploads')).toMatchObject({
      Resource: 'arn:aws:s3:::cdl-dev-x-ingest-123456789012',
      Condition: { StringLike: { 's3:prefix': ['batches/*'] } },
    });
  });

  it('sends failed asynchronous runs to an encrypted, alarmed dead-letter queue', () => {
    ingest.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'cdl-dev-x-ingest-dlq',
      SqsManagedSseEnabled: true,
      MessageRetentionPeriod: 14 * 24 * 3600,
    });
    ingest.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
      DestinationConfig: { OnFailure: { Destination: Match.anyValue() } },
    });
    ingest.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'cdl-dev-x-ingest-dlq-not-empty',
      MetricName: 'ApproximateNumberOfMessagesVisible',
      ActionsEnabled: false,
    });
  });

  it('updates the function only after the migrator Trigger ran', () => {
    const trigger = synthesized.stacks.data.migrationTrigger;
    expect(synthesized.stacks.ingest.validator.function.node.dependencies).toContain(trigger);
    expect(synthesized.stacks.ingest.dependencies.map((s) => s.stackName).sort()).toEqual([
      'Cdl-dev-x-Data',
      'Cdl-dev-x-Foundation',
    ]);
  });

  it('outputs the validator name for the integration tests', () => {
    ingest.hasOutput('ValidatorFunctionName', {});
  });
});

interface AslState {
  Type: string;
  Next?: string;
  End?: boolean;
  Default?: string;
  Resource?: string;
  ResultPath?: string;
  Retry?: { ErrorEquals: string[]; MaxAttempts?: number }[];
  Catch?: { ErrorEquals: string[]; Next: string; ResultPath?: string }[];
  ItemProcessor?: { ProcessorConfig: unknown; StartAt: string; States: Record<string, AslState> };
  ItemReader?: unknown;
  ResultWriter?: unknown;
  MaxConcurrency?: number;
  ToleratedFailurePercentage?: number;
  Choices?: unknown[];
}

describe('Ingest stack: processing workflow (S5b)', () => {
  const synthesized = synthStage('dev-x');
  const ingest = synthesized.templates.ingest;
  const resources = resourcesOf(ingest);
  const machine = resources.find(([, r]) => r.Type === 'AWS::StepFunctions::StateMachine')?.[1];
  // Function ARNs are tokens inside the definition; stand-ins keep it valid JSON.
  const parts = (machine?.Properties?.['DefinitionString'] as { 'Fn::Join': [string, unknown[]] })[
    'Fn::Join'
  ][1];
  const definition = JSON.parse(
    parts.map((part) => (typeof part === 'string' ? part : 'TOKEN')).join(''),
  ) as { StartAt: string; States: Record<string, AslState> };
  const states = definition.States;
  const child = states['ProcessFileSets']?.ItemProcessor;

  it('is a Standard state machine with tracing and logs at the stage level', () => {
    ingest.hasResourceProperties('AWS::StepFunctions::StateMachine', {
      StateMachineName: 'cdl-dev-x-ingest-batch',
      StateMachineType: 'STANDARD',
      TracingConfiguration: { Enabled: true },
      LoggingConfiguration: Match.objectLike({ Level: 'ALL', IncludeExecutionData: true }),
    });
    ingest.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: '/cdl-dev-x/states/ingest-batch',
      RetentionInDays: 14,
    });
    ingest.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'cdl-dev-x-ingest-batch-failures',
      MetricName: 'ExecutionsFailed',
    });
  });

  it('starts, maps every file set through Standard children, then finishes', () => {
    expect(definition.StartAt).toBe('Start');
    expect(states['Start']).toMatchObject({ Next: 'AnythingToProcess', ResultPath: '$.start' });
    expect(states['AnythingToProcess']).toMatchObject({ Default: 'AlreadyProcessed' });
    expect(states['ProcessFileSets']).toMatchObject({
      Type: 'Map',
      Next: 'Finish',
      MaxConcurrency: 10,
      ToleratedFailurePercentage: 100,
      ItemReader: {
        ReaderConfig: { InputType: 'JSON' },
        Parameters: { 'Bucket.$': '$.start.bucket', 'Key.$': '$.start.itemsKey' },
      },
      ResultWriter: {
        Parameters: { 'Bucket.$': '$.start.bucket', 'Prefix.$': '$.start.resultsPrefix' },
      },
      ItemProcessor: { ProcessorConfig: { Mode: 'DISTRIBUTED', ExecutionType: 'STANDARD' } },
    });
    for (const name of ['Start', 'ProcessFileSets', 'Finish']) {
      expect(states[name]?.Catch, name).toEqual([
        { ErrorEquals: ['States.ALL'], ResultPath: '$.error', Next: 'FinishFailed' },
      ]);
    }
    expect(states['FinishFailed']?.Next).toBe('BatchFailed');
  });

  it('runs mime → digest → exif → master → (pyramid) → finalize with retries and a Catch', () => {
    expect(child?.StartAt).toBe('Mime');
    const order: string[] = [];
    // An image that is not a TIFF: MediaKind's second rule (the first is a TIFF's, S16h).
    const rule: Readonly<Record<string, number>> = { MediaKind: 1 };
    for (let name: string | undefined = 'Mime'; name !== undefined;) {
      order.push(name);
      const state: AslState | undefined = child?.States[name];
      name =
        state?.Type === 'Choice'
          ? (state.Choices?.[rule[name] ?? 0] as { Next: string }).Next
          : state?.Next;
    }
    expect(order).toEqual(['Mime', 'Digest', 'Exif', 'Master', 'MediaKind', 'Pyramid', 'Finalize']);
    expect(child?.States['MediaKind']?.Default).toBe('Finalize');
    for (const name of ['Mime', 'Digest', 'Exif', 'Master', 'SplitTiff', 'Pyramid', 'Finalize']) {
      const state = child?.States[name];
      expect(state?.Catch, name).toEqual([
        { ErrorEquals: ['States.ALL'], ResultPath: '$.error', Next: 'MarkFailed' },
      ]);
      expect(state?.Retry?.find((r) => r.ErrorEquals.includes('PermanentError'))).toEqual({
        ErrorEquals: ['PermanentError'],
        MaxAttempts: 0,
      });
      expect(state?.Retry?.at(-1)?.ErrorEquals).toEqual(['States.ALL']);
    }
    expect(child?.States['MarkFailed']?.Next).toBe('FileSetFailed');
    expect(child?.States['FileSetFailed']?.Type).toBe('Fail');
  });

  it('splits PDFs of document works, renders their pages in a nested map, then covers them', () => {
    const choices = (child?.States['MediaKind']?.Choices ?? []) as {
      And: { Variable: string; StringEquals: string }[];
      Next: string;
    }[];
    expect(choices.map((c) => [c.And.map((a) => a.StringEquals), c.Next])).toEqual([
      // A TIFF (once its type is known), the S16h test below.
      [['A', 'image', undefined, 'image/tiff'], 'SplitTiff'],
      [['A', 'image'], 'Pyramid'],
      // Video or audio (an Or), the S16b test below.
      [['A', undefined], 'Probe'],
      [['A', 'document'], 'SplitPdf'],
    ]);
    expect(child?.States['SplitPdf']).toMatchObject({
      ResultPath: '$.results.pages',
      Next: 'RenderPages',
    });
    expect(child?.States['RenderPages']).toMatchObject({
      Type: 'Map',
      Next: 'PdfCover',
      MaxConcurrency: 10,
      ToleratedFailurePercentage: 100,
      ResultPath: '$.rendered',
      ItemReader: {
        ReaderConfig: { InputType: 'JSON' },
        Parameters: { 'Bucket.$': '$.results.pages.bucket', 'Key.$': '$.results.pages.itemsKey' },
      },
      ResultWriter: {
        Parameters: {
          'Bucket.$': '$.results.pages.bucket',
          'Prefix.$': '$.results.pages.resultsPrefix',
        },
      },
      ItemProcessor: {
        ProcessorConfig: { Mode: 'DISTRIBUTED', ExecutionType: 'STANDARD' },
        StartAt: 'RenderPage',
      },
    });
    const page = child?.States['RenderPages']?.ItemProcessor?.States['RenderPage'];
    expect(page?.End).toBe(true);
    expect(page?.Retry?.map((r) => r.ErrorEquals).slice(1)).toEqual([
      ['PermanentError'],
      ['Lambda.TooManyRequestsException'],
      ['States.ALL'],
    ]);
    expect(child?.States['PdfCover']).toMatchObject({
      ResultPath: '$.results.pyramid',
      Next: 'Finalize',
    });
    for (const name of ['SplitPdf', 'RenderPages', 'PdfCover']) {
      expect(child?.States[name]?.Catch, name).toEqual([
        { ErrorEquals: ['States.ALL'], ResultPath: '$.error', Next: 'MarkFailed' },
      ]);
    }
  });

  it('splits TIFFs of image works and pages multi-page ones like PDFs (S16h)', () => {
    const [tiff] = (child?.States['MediaKind']?.Choices ?? []) as {
      And: Record<string, unknown>[];
    }[];
    expect(tiff?.And).toEqual([
      { Variable: '$.role', StringEquals: 'A' },
      { Variable: '$.workType', StringEquals: 'image' },
      { Variable: '$.results.mime.mime', IsPresent: true },
      { Variable: '$.results.mime.mime', StringEquals: 'image/tiff' },
    ]);
    expect(child?.States['SplitTiff']).toMatchObject({
      ResultPath: '$.results.pages',
      Next: 'TiffPages',
    });
    expect(child?.States['TiffPages']).toMatchObject({
      Type: 'Choice',
      Choices: [
        { Variable: '$.results.pages.pageCount', NumericGreaterThan: 1, Next: 'RenderPages' },
      ],
      Default: 'Pyramid',
    });
    expect(child?.States['SplitTiff']?.Catch).toEqual([
      { ErrorEquals: ['States.ALL'], ResultPath: '$.error', Next: 'MarkFailed' },
    ]);
    ingest.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'cdl-dev-x-ingest-tiff-split',
      MemorySize: 512,
      Timeout: 120,
      Environment: {
        Variables: Match.objectLike({
          CDL_MASTERS_BUCKET: 'cdl-dev-x-masters-123456789012',
          CDL_ARTIFACTS_BUCKET: 'cdl-dev-x-artifacts-123456789012',
        }),
      },
    });
    // TIFF pages take the pyramid step's limit (ADR 0026).
    ingest.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'cdl-dev-x-ingest-pdf-page',
      Environment: { Variables: Match.objectLike({ CDL_PYRAMID_MAX_PIXELS: '400000000' }) },
    });
  });

  it('sizes the PDF functions for the 3008 MB quota, one page per invocation, 10 in flight', () => {
    ingest.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'cdl-dev-x-ingest-pdf-page',
      MemorySize: 3008,
      Timeout: 300,
      EphemeralStorage: { Size: 10240 },
      ReservedConcurrentExecutions: 10,
      Environment: { Variables: Match.objectLike({ CDL_PDFIUM_WASM: '/var/task/pdfium.wasm' }) },
    });
    ingest.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'cdl-dev-x-ingest-pdf-split',
      MemorySize: 3008,
      EphemeralStorage: { Size: 10240 },
      Environment: {
        Variables: Match.objectLike({
          CDL_MEDIA_BUCKET: 'cdl-dev-x-media-123456789012',
          CDL_PDFIUM_WASM: '/var/task/pdfium.wasm',
        }),
      },
    });
    ingest.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'cdl-dev-x-ingest-pdf-cover',
      MemorySize: 512,
    });
  });

  it('sizes the pyramid step for the 3008 MB quota with 10 GB of /tmp and 10 in flight', () => {
    ingest.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'cdl-dev-x-ingest-pyramid',
      MemorySize: 3008,
      Timeout: 900,
      EphemeralStorage: { Size: 10240 },
      ReservedConcurrentExecutions: 10,
      Architectures: ['arm64'],
    });
    for (const name of ['batch', 'mime', 'digest', 'exif', 'master', 'finalize']) {
      ingest.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: `cdl-dev-x-ingest-${name}`,
        Runtime: 'nodejs24.x',
      });
    }
  });

  it('grants each step literal ARNs on its prefixes only', () => {
    const statementsOf = (id: string) => {
      const fn = resources.find(
        ([logicalId, r]) => r.Type === 'AWS::Lambda::Function' && logicalId.includes(id),
      );
      const role = (fn?.[1].Properties?.['Role'] as { 'Fn::GetAtt': [string] })['Fn::GetAtt'][0];
      const policy = resources.find(
        ([, r]) =>
          r.Type === 'AWS::IAM::Policy' &&
          JSON.stringify(r.Properties?.['Roles']) === JSON.stringify([{ Ref: role }]),
      );
      return (policy?.[1].Properties?.['PolicyDocument'] as { Statement: Statement[] }).Statement;
    };
    const s3Of = (id: string) =>
      statementsOf(id)
        .filter((s) => JSON.stringify(s.Action).includes('s3:'))
        .map((s) => [s.Sid, s.Action, s.Resource]);
    const bucket = (purpose: string) => `arn:aws:s3:::cdl-dev-x-${purpose}-123456789012`;
    expect(s3Of('WorkflowMime')).toEqual([
      ['ReadBatchUploads', 's3:GetObject', `${bucket('ingest')}/batches/*`],
    ]);
    expect(s3Of('WorkflowMaster')).toEqual([
      ['ReadBatchUploads', 's3:GetObject', `${bucket('ingest')}/batches/*`],
      ['WriteMasters', ['s3:GetObject', 's3:PutObject'], `${bucket('masters')}/masters/*`],
    ]);
    expect(s3Of('WorkflowPyramid')).toEqual([
      ['ReadMasters', ['s3:GetObject', 's3:GetObjectVersion'], `${bucket('masters')}/masters/*`],
      ['WritePyramids', 's3:PutObject', `${bucket('derivatives')}/pyramids/*`],
      ['ReadFrameCaptures', 's3:GetObject', `${bucket('derivatives')}/work/*`],
    ]);
    expect(s3Of('WorkflowProbe')).toEqual([
      ['ReadMasters', 's3:GetObject', `${bucket('masters')}/masters/*`],
    ]);
    expect(s3Of('WorkflowMediaCollect')).toEqual([
      ['ReadBatchUploads', 's3:GetObject', `${bucket('ingest')}/batches/*`],
      ['WriteCaptions', ['s3:GetObject', 's3:PutObject'], `${bucket('media')}/media/*`],
      ['ListFrameCaptures', 's3:ListBucket', bucket('derivatives')],
    ]);
    expect(s3Of('WorkflowBatch')).toEqual([
      ['WriteItemManifests', 's3:PutObject', `${bucket('artifacts')}/batches/*`],
    ]);
    expect(s3Of('WorkflowPdfSplit')).toEqual([
      ['ReadMasters', ['s3:GetObject', 's3:GetObjectVersion'], `${bucket('masters')}/masters/*`],
      ['WritePageLists', 's3:PutObject', `${bucket('artifacts')}/batches/*`],
      ['WriteDownloadCopies', ['s3:GetObject', 's3:PutObject'], `${bucket('media')}/media/*`],
    ]);
    expect(s3Of('WorkflowPdfPage')).toEqual([
      ['ReadMasters', ['s3:GetObject', 's3:GetObjectVersion'], `${bucket('masters')}/masters/*`],
      ['WritePyramids', 's3:PutObject', `${bucket('derivatives')}/pyramids/*`],
      ['WriteRawText', 's3:PutObject', `${bucket('derivatives')}/text/*`],
    ]);
    // Page text (S16e): Textract gets the page image in the request, so it needs no S3 grant.
    expect(
      statementsOf('WorkflowPdfPage').filter((s) => JSON.stringify(s.Action).includes('textract')),
    ).toEqual([
      {
        Sid: 'DetectPageText',
        Effect: 'Allow',
        Action: 'textract:DetectDocumentText',
        Resource: '*',
      },
    ]);
    expect(
      resources
        .map(([, r]) => JSON.stringify(r.Properties ?? {}))
        .filter((json) => json.includes('textract:') && !json.includes('DetectDocumentText')),
    ).toEqual([]);
    expect(s3Of('WorkflowTiffSplit')).toEqual([
      ['ReadMasters', ['s3:GetObject', 's3:GetObjectVersion'], `${bucket('masters')}/masters/*`],
      ['WritePageLists', 's3:PutObject', `${bucket('artifacts')}/batches/*`],
    ]);
    expect(s3Of('WorkflowPdfCover')).toEqual([
      ['CopyCovers', ['s3:GetObject', 's3:PutObject'], `${bucket('derivatives')}/pyramids/*`],
    ]);
    expect(s3Of('WorkflowFinalize')).toEqual([]);
  });

  it('updates every step function only after the migrator Trigger ran', () => {
    const trigger = synthesized.stacks.data.migrationTrigger;
    for (const fn of Object.values(synthesized.stacks.ingest.workflow.functions)) {
      expect(fn.function.node.dependencies).toContain(trigger);
    }
  });

  it('outputs the state machine for the integration tests', () => {
    ingest.hasOutput('IngestStateMachineArn', {});
    ingest.hasOutput('IngestDeadLetterQueueUrl', {});
  });

  describe('video and audio (S16b)', () => {
    const bucket = (purpose: string) => `arn:aws:s3:::cdl-dev-x-${purpose}-123456789012`;

    it('streams access files of video and audio works: probe → transcode → collect → (poster)', () => {
      const choices = child?.States['MediaKind']?.Choices as { Next: string }[];
      expect(choices.map((choice) => choice.Next)).toEqual([
        'SplitTiff',
        'Pyramid',
        'Probe',
        'SplitPdf',
      ]);
      expect(JSON.stringify(choices[2])).toContain('"StringEquals":"video"');
      expect(JSON.stringify(choices[2])).toContain('"StringEquals":"audio"');
      expect(child?.States['Probe']).toMatchObject({
        Next: 'Transcode',
        ResultPath: '$.results.probe',
      });
      expect(child?.States['Collect']).toMatchObject({
        Next: 'NeedsPoster',
        ResultPath: '$.results.collect',
      });
      expect(child?.States['NeedsPoster']).toMatchObject({
        Default: 'Finalize',
        Choices: [{ Variable: '$.workType', StringEquals: 'video', Next: 'Poster' }],
      });
      // The poster is the pyramid function's, and lands where finalize reads pyramids.
      expect(child?.States['Poster']).toMatchObject({
        Next: 'Finalize',
        ResultPath: '$.results.pyramid',
      });
      for (const name of ['Probe', 'Collect', 'Poster']) {
        expect(child?.States[name]?.Catch, name).toEqual([
          { ErrorEquals: ['States.ALL'], ResultPath: '$.error', Next: 'MarkFailed' },
        ]);
      }
    });

    it('waits for the MediaConvert job the probe step built, for at most 3 hours', () => {
      expect(child?.States['Transcode']).toMatchObject({
        Type: 'Task',
        Resource: 'arn:TOKEN:states:::mediaconvert:createJob.sync',
        Parameters: {
          Role: 'TOKEN',
          'Settings.$': '$.results.probe.settings',
          'UserMetadata.$': '$.results.probe.userMetadata',
        },
        ResultSelector: { 'jobId.$': '$.Job.Id', 'outputGroups.$': '$.Job.OutputGroupDetails' },
        ResultPath: '$.results.transcode',
        TimeoutSeconds: 10_800,
        Next: 'Collect',
        Retry: [
          expect.objectContaining({ ErrorEquals: ['MediaConvert.TooManyRequestsException'] }),
        ],
        Catch: [{ ErrorEquals: ['States.ALL'], ResultPath: '$.error', Next: 'MarkFailed' }],
      });
    });

    it('runs jobs under a role MediaConvert of this account alone may assume', () => {
      const role = resources.find(
        ([id, r]) => r.Type === 'AWS::IAM::Role' && id.includes('MediaConvertRole'),
      );
      expect(role?.[1].Properties?.['AssumeRolePolicyDocument']).toEqual({
        Version: '2012-10-17',
        Statement: [
          {
            Action: 'sts:AssumeRole',
            Effect: 'Allow',
            Principal: { Service: 'mediaconvert.amazonaws.com' },
            Condition: { StringEquals: { 'aws:SourceAccount': '123456789012' } },
          },
        ],
      });
      const policy = resources.find(
        ([, r]) =>
          r.Type === 'AWS::IAM::Policy' &&
          JSON.stringify(r.Properties?.['Roles']) === JSON.stringify([{ Ref: role?.[0] }]),
      );
      const statements = (policy?.[1].Properties?.['PolicyDocument'] as { Statement: Statement[] })
        .Statement;
      expect(statements.map((s) => [s.Sid, s.Action, s.Resource])).toEqual([
        ['ReadMasters', 's3:GetObject', `${bucket('masters')}/masters/*`],
        ['WriteStreams', 's3:PutObject', `${bucket('media')}/media/*`],
        ['WriteFrameCaptures', 's3:PutObject', `${bucket('derivatives')}/work/*`],
      ]);
    });

    it('lets the state machine pass that role to MediaConvert only, and run and watch jobs', () => {
      const policy = resources.find(
        ([id, r]) => r.Type === 'AWS::IAM::Policy' && id.includes('StateMachineRoleDefaultPolicy'),
      );
      const statements = (policy?.[1].Properties?.['PolicyDocument'] as { Statement: Statement[] })
        .Statement;
      expect(statements).toContainEqual(
        expect.objectContaining({
          Action: 'iam:PassRole',
          Condition: { StringLike: { 'iam:PassedToService': 'mediaconvert.amazonaws.com' } },
        }),
      );
      const actions = statements.flatMap((s) => [s.Action].flat());
      for (const action of [
        'mediaconvert:CreateJob',
        'mediaconvert:GetJob',
        'mediaconvert:CancelJob',
        'events:PutTargets',
        'events:PutRule',
        'events:DescribeRule',
      ]) {
        expect(actions).toContain(action);
      }
    });

    it('probes with a bundled SDK and tags jobs with the stage; collect writes to the media bucket', () => {
      ingest.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: 'cdl-dev-x-ingest-probe',
        MemorySize: 512,
        Environment: {
          Variables: Match.objectLike({
            CDL_MASTERS_BUCKET: 'cdl-dev-x-masters-123456789012',
            CDL_MEDIA_BUCKET: 'cdl-dev-x-media-123456789012',
            CDL_DERIVATIVES_BUCKET: 'cdl-dev-x-derivatives-123456789012',
            CDL_STAGE: 'cdl-dev-x',
          }),
        },
      });
      ingest.hasResourceProperties('AWS::IAM::Policy', {
        PolicyDocument: Match.objectLike({
          Statement: Match.arrayWith([
            { Sid: 'ProbeMedia', Effect: 'Allow', Action: 'mediaconvert:Probe', Resource: '*' },
          ]),
        }),
      });
      ingest.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: 'cdl-dev-x-ingest-media-collect',
        Environment: {
          Variables: Match.objectLike({ CDL_MEDIA_BUCKET: 'cdl-dev-x-media-123456789012' }),
        },
      });
    });

    it('lets the validator take video and audio works', () => {
      ingest.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: 'cdl-dev-x-ingest-validate',
        Environment: {
          Variables: Match.objectLike({ CDL_INGESTIBLE_WORK_TYPES: 'image,video,audio,document' }),
        },
      });
    });
  });
});
