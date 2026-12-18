import { CfnOutput, Duration, Stack, Validations, type StackProps } from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import type * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as sns from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';
import { join } from 'node:path';
import { CdlFunction, REPO_ROOT } from '../constructs/cdl-function.js';
import { dataApiEnvironment, grantDataApiAccess } from '../constructs/data-api-access.js';
import { HttpApiWithAuth } from '../constructs/http-api-with-auth.js';
import { ingestStateMachineName } from '../constructs/ingest-workflow.js';
import {
  EXPORTS_PREFIX,
  IMPORTS_PREFIX,
  METADATA_JOBS_ENV,
  MetadataJobs,
  metadataJobsFunctionName,
} from '../constructs/metadata-jobs.js';
import {
  BrowseFacetsRefresher,
  CollectionCascade,
  ContentEmbedder,
  enableContentSearch,
  enableRelayNudge,
  OutboxRelay,
} from '../constructs/outbox-events.js';
import { PublicHttpApi } from '../constructs/openapi-http-api.js';
import { TranscribeWorkflow } from '../constructs/transcribe-workflow.js';
import { resourceName, type StageConfig } from '../stages.js';
import type { DataStack } from './data-stack.js';
import {
  BATCHES_PREFIX,
  INGEST_ENV,
  validatorFunctionName,
  type IngestStack,
} from './ingest-stack.js';

export interface ApiStackProps extends StackProps {
  readonly stage: StageConfig;
  readonly data: DataStack;
  readonly ingest: IngestStack;
  /** The stage bus `cdl-<stage>` (Foundation stack): the outbox relay publishes to it. */
  readonly eventBus: events.EventBus;
  readonly alarmTopic: sns.ITopic;
}

/** The committed Admin API document (emitted from the Hono app; ADR 0019). */
export const ADMIN_OPENAPI_FILE = join(REPO_ROOT, 'openapi/admin.json');

/** The committed Public API document (emitted from its Hono app; ADR 0021). */
export const PUBLIC_OPENAPI_FILE = join(REPO_ROOT, 'openapi/public.json');

/** Public API throttling (build plan §6.10: public 50 rps, burst 100), behind CloudFront. */
export const PUBLIC_API_THROTTLE = { rateLimit: 50, burstLimit: 100 } as const;

/**
 * Stateless API layer (build plan §6.2, §6.4). S4: the Admin HTTP API, with one route per
 * operation of `openapi/admin.json`, each behind the Cognito JWT authorizer, integrated with the
 * admin-api Lambda (which checks groups itself); S5a lets it sign batch upload URLs and start
 * the validator (ADR 0023). S6: the anonymous Public HTTP API (search and reads, one route
 * per operation of `openapi/public.json`) and its public-api Lambda, served through
 * CloudFront by the Edge stack. S9: the metadata-jobs function (CSV and MODS exports, CSV
 * re-imports), which the Admin API invokes asynchronously (ADR 0027). S11a: the outbox relay,
 * nudged by every writer after it commits (ADR 0039); S14a: the content embedder on the bus's
 * `file-set-added` events (ADR 0040); S11b: the collection cascade, which rebuilds members'
 * documents after collection changes (ADR 0042). S2: TranscribeFileSet on video and audio
 * `file-set-added` events, whose transcripts the content embedder embeds.
 */
export class ApiStack extends Stack {
  readonly adminApi: HttpApiWithAuth;
  readonly adminFunction: CdlFunction;
  readonly publicApi: PublicHttpApi;
  readonly publicFunction: CdlFunction;
  readonly metadataJobs: MetadataJobs;
  readonly outboxRelay: OutboxRelay;
  readonly contentEmbedder: ContentEmbedder;
  readonly collectionCascade: CollectionCascade;
  readonly browseFacets: BrowseFacetsRefresher;
  readonly transcribe: TranscribeWorkflow;

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);
    const { stage, data, ingest } = props;
    const ingestBucket = data.ingestBucket.literalName;
    const validatorName = validatorFunctionName(stage);
    const { partition, region, account } = Stack.of(this);
    const stateMachineArn = `arn:${partition}:states:${region}:${account}:stateMachine:${ingestStateMachineName(stage)}`;
    const artifactsBucket = data.artifactsBucket.literalName;
    const jobsName = metadataJobsFunctionName(stage);

    this.adminFunction = new CdlFunction(this, 'AdminApiFunction', {
      stage,
      name: 'admin-api',
      description: `Admin API of ${stage.prefix} (Hono, Data API)`,
      entry: join(REPO_ROOT, 'packages/admin-api/src/lambda.ts'),
      memorySize: 1024,
      // API Gateway gives up after 30 s; the handler answers 503 before that if Aurora is slow
      // to resume.
      timeout: Duration.seconds(29),
      environment: {
        ...dataApiEnvironment(data),
        [INGEST_ENV.bucket]: ingestBucket,
        [INGEST_ENV.validatorFunction]: validatorName,
        [INGEST_ENV.stateMachine]: stateMachineArn,
        [METADATA_JOBS_ENV.artifactsBucket]: artifactsBucket,
        [METADATA_JOBS_ENV.jobsFunction]: jobsName,
      },
      alarmTopic: props.alarmTopic,
    });
    grantDataApiAccess(data, this.adminFunction.function);
    this.grantBatchIngest(stage, ingestBucket, validatorName, stateMachineArn);

    this.metadataJobs = new MetadataJobs(this, 'MetadataJobs', {
      stage,
      database: data,
      ingestBucket,
      artifactsBucket,
      alarmTopic: props.alarmTopic,
      executeAfter: data.migrationTrigger,
    });
    this.grantMetadataJobs(stage, ingestBucket, artifactsBucket, jobsName);
    // The validator and the state machine it starts by name must exist first.
    this.addStackDependency(ingest, 'the Admin API invokes the validator and workflow by name');
    // New code never meets an old schema: the function updates only after the migrator ran.
    data.migrationTrigger.executeBefore(this.adminFunction.function);

    this.outboxRelay = new OutboxRelay(this, 'OutboxRelay', {
      stage,
      database: data,
      eventBus: props.eventBus,
      alarmTopic: props.alarmTopic,
      executeAfter: data.migrationTrigger,
    });
    enableRelayNudge(this.adminFunction, stage);
    enableRelayNudge(this.metadataJobs.function, stage);
    this.collectionCascade = new CollectionCascade(this, 'CollectionCascade', {
      stage,
      database: data,
      eventBus: props.eventBus,
      alarmTopic: props.alarmTopic,
      executeAfter: data.migrationTrigger,
    });
    this.browseFacets = new BrowseFacetsRefresher(this, 'BrowseFacets', {
      stage,
      database: data,
      eventBus: props.eventBus,
      alarmTopic: props.alarmTopic,
      executeAfter: data.migrationTrigger,
    });
    this.contentEmbedder = new ContentEmbedder(this, 'ContentEmbedder', {
      stage,
      database: data,
      eventBus: props.eventBus,
      alarmTopic: props.alarmTopic,
      executeAfter: data.migrationTrigger,
      // The Edge stack's IIIF image function (deterministic name; Edge depends on this stack).
      iiifFunctionName: resourceName(stage, 'iiif-image'),
    });
    this.transcribe = new TranscribeWorkflow(this, 'TranscribeFileSet', {
      stage,
      database: data,
      eventBus: props.eventBus,
      alarmTopic: props.alarmTopic,
      buckets: {
        masters: data.mastersBucket.literalName,
        derivatives: data.derivativesBucket.literalName,
      },
      executeAfter: data.migrationTrigger,
    });

    this.adminApi = new HttpApiWithAuth(this, 'AdminApi', {
      stage,
      name: 'admin-api',
      description: `CDL ${stage.name}: Admin API (Cognito JWT on every route)`,
      handler: this.adminFunction.function,
      userPool: data.users.userPool,
      userPoolClients: [data.users.adminUiClient],
      openApiFile: ADMIN_OPENAPI_FILE,
      throttle: stage.adminApiThrottle,
    });

    this.publicFunction = new CdlFunction(this, 'PublicApiFunction', {
      stage,
      name: 'public-api',
      description: `Public API of ${stage.prefix} (Hono, Data API; search and reads)`,
      entry: join(REPO_ROOT, 'packages/public-api/src/lambda.ts'),
      memorySize: 1024,
      timeout: Duration.seconds(29),
      environment: dataApiEnvironment(data),
      alarmTopic: props.alarmTopic,
    });
    // S13 replaces the shared secret with a read-only database role for this function.
    grantDataApiAccess(data, this.publicFunction.function);
    enableContentSearch(this.publicFunction);
    data.migrationTrigger.executeBefore(this.publicFunction.function);

    this.publicApi = new PublicHttpApi(this, 'PublicApi', {
      stage,
      name: 'public-api',
      description: `CDL ${stage.name}: Public API (anonymous, read-only)`,
      handler: this.publicFunction.function,
      openApiFile: PUBLIC_OPENAPI_FILE,
      throttle: PUBLIC_API_THROTTLE,
      // For callers of the execute-api URL; CloudFront adds its own CORS headers.
      corsPreflight: {
        allowOrigins: ['*'],
        allowMethods: [apigwv2.CorsHttpMethod.GET, apigwv2.CorsHttpMethod.HEAD],
        maxAge: Duration.days(1),
      },
    });

    new CfnOutput(this, 'AdminApiUrl', { value: this.adminApi.url });
    new CfnOutput(this, 'AdminApiId', { value: this.adminApi.api.apiId });
    new CfnOutput(this, 'AdminApiFunctionName', {
      value: this.adminFunction.function.functionName,
    });
    new CfnOutput(this, 'MetadataJobsFunctionName', {
      value: this.metadataJobs.function.function.functionName,
    });
    new CfnOutput(this, 'MetadataJobsDeadLetterQueueUrl', {
      value: this.metadataJobs.deadLetters.queueUrl,
    });
    new CfnOutput(this, 'OutboxRelayFunctionName', {
      value: this.outboxRelay.function.function.functionName,
    });
    new CfnOutput(this, 'CollectionCascadeFunctionName', {
      value: this.collectionCascade.function.function.functionName,
    });
    new CfnOutput(this, 'CollectionCascadeDeadLetterQueueUrl', {
      value: this.collectionCascade.deadLetters.queueUrl,
    });
    new CfnOutput(this, 'BrowseFacetsFunctionName', {
      value: this.browseFacets.function.function.functionName,
    });
    new CfnOutput(this, 'BrowseFacetsDeadLetterQueueUrl', {
      value: this.browseFacets.deadLetters.queueUrl,
    });
    new CfnOutput(this, 'ContentEmbedderFunctionName', {
      value: this.contentEmbedder.function.function.functionName,
    });
    new CfnOutput(this, 'TranscribeStateMachineArn', {
      value: this.transcribe.stateMachine.stateMachineArn,
    });
    new CfnOutput(this, 'ContentEmbedderDeadLetterQueueUrl', {
      value: this.contentEmbedder.deadLetters.queueUrl,
    });
    new CfnOutput(this, 'PublicApiUrl', { value: this.publicApi.url });
    new CfnOutput(this, 'PublicApiId', { value: this.publicApi.api.apiId });
    new CfnOutput(this, 'PublicApiFunctionName', {
      value: this.publicFunction.function.functionName,
    });
  }

  /**
   * Presigned uploads are signed with the function's own credentials, so it needs PutObject on
   * batch keys (and nothing else in the bucket); validation runs are asynchronous invocations
   * of the one validator function, and approval starts the IngestBatch workflow (ADR 0025).
   * Literal ARNs: all three names are deterministic.
   */
  private grantBatchIngest(
    stage: StageConfig,
    ingestBucket: string,
    validatorName: string,
    stateMachineArn: string,
  ) {
    const { partition, region, account } = Stack.of(this);
    const uploadsArn = `arn:${partition}:s3:::${ingestBucket}/${BATCHES_PREFIX}*`;
    const role = this.adminFunction.role;
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'SignBatchUploads',
        actions: ['s3:PutObject'],
        resources: [uploadsArn],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'StartBatchValidation',
        actions: ['lambda:InvokeFunction'],
        resources: [`arn:${partition}:lambda:${region}:${account}:function:${validatorName}`],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'StartBatchProcessing',
        actions: ['states:StartExecution'],
        resources: [stateMachineArn],
      }),
    );
    Validations.of(role).acknowledge({
      id: `AwsSolutions-IAM5[Resource::${uploadsArn}]`,
      reason:
        `Signs upload URLs for any batch of ${stage.prefix}: keys are batches/<batch id>/..., ` +
        'so the grant is PutObject on that prefix of the one ingest bucket.',
    });
  }
  /**
   * Exports and imports (ADR 0027): the function signs import sheet uploads (ingest bucket,
   * `imports/*`) and export downloads (artifacts bucket, `exports/*`) with its own credentials,
   * and starts the one metadata-jobs function. Literal ARNs: all names are deterministic.
   */
  private grantMetadataJobs(
    stage: StageConfig,
    ingestBucket: string,
    artifactsBucket: string,
    jobsName: string,
  ) {
    const { partition, region, account } = Stack.of(this);
    const sheetsArn = `arn:${partition}:s3:::${ingestBucket}/${IMPORTS_PREFIX}*`;
    const exportsArn = `arn:${partition}:s3:::${artifactsBucket}/${EXPORTS_PREFIX}*`;
    const role = this.adminFunction.role;
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'SignImportSheetUploads',
        actions: ['s3:PutObject'],
        resources: [sheetsArn],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'SignExportDownloads',
        actions: ['s3:GetObject'],
        resources: [exportsArn],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'StartMetadataJobs',
        actions: ['lambda:InvokeFunction'],
        resources: [`arn:${partition}:lambda:${region}:${account}:function:${jobsName}`],
      }),
    );
    for (const [arn, reason] of [
      [sheetsArn, `Signs sheet upload URLs for any import of ${stage.prefix} (imports/<id>/...).`],
      [exportsArn, `Signs download URLs for any export of ${stage.prefix} (exports/<id>/...).`],
    ] as const) {
      Validations.of(role).acknowledge({ id: `AwsSolutions-IAM5[Resource::${arn}]`, reason });
    }
  }
}
