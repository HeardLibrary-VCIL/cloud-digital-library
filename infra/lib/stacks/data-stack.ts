import { CfnOutput, Duration, Stack, Validations, type StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type * as sns from 'aws-cdk-lib/aws-sns';
import * as triggers from 'aws-cdk-lib/triggers';
import type { Construct } from 'constructs';
import { join } from 'node:path';
import { CdlBucket } from '../constructs/cdl-bucket.js';
import { CdlUserPool } from '../constructs/cdl-user-pool.js';
import { CdlFunction, REPO_ROOT } from '../constructs/cdl-function.js';
import {
  dataApiEnvironment,
  grantDataApiAccess,
  type DataApiDatabase,
} from '../constructs/data-api-access.js';
import { ownProviderLogGroup } from '../constructs/raw-resources.js';
import { resourceName, type StageConfig } from '../stages.js';
import { UI_DEV_ORIGIN } from './edge-stack.js';

export interface DataStackProps extends StackProps {
  readonly stage: StageConfig;
  readonly vpc: ec2.Vpc;
  readonly alarmTopic: sns.ITopic;
}

/** Aurora PostgreSQL 17.9: the account default and newest version the CDK names (ADR 0018). */
export const AURORA_ENGINE_VERSION = rds.AuroraPostgresEngineVersion.VER_17_9;
export const DATABASE_NAME = 'cdl';

/**
 * Web origins allowed to PUT to the ingest bucket from a browser (presigned batch uploads and
 * import sheets, ADR 0028): the stage's CloudFront distribution, whose domain this stack cannot
 * know (it is created later, in the Edge stack), so any `*.cloudfront.net` origin; on dev stages
 * also the Vite dev server. CORS only decides which pages may read S3's answer: the presigned
 * URL, signed for one key, type and size, is what authorizes an upload.
 */
export function ingestUploadOrigins(stage: StageConfig): string[] {
  return ['https://*.cloudfront.net', ...(stage.kind === 'dev' ? [UI_DEV_ORIGIN] : [])];
}

/** Exports expire from the artifacts bucket after this many days (ADR 0027). */
export const EXPORT_RETENTION_DAYS = 30;

/**
 * Key prefix of everything in the media bucket, served by the Edge stack at the same path
 * (`/media/*`; `MEDIA_PREFIX` in `@cdl/iiif-image/pairtree`).
 */
export const MEDIA_PREFIX = 'media/';

/**
 * Stateful per-stage data (build plan §6.1, §6.2). S3 adds the buckets (ADR 0016); S1 adds
 * the Aurora PostgreSQL Serverless v2 cluster (scales to 0 ACU, Data API, isolated subnets) and
 * the migrator, run by a CDK Trigger on every deploy that changes it (ADR 0017, ADR 0018); S4
 * adds the Cognito user pool (ADR 0005, ADR 0019). Termination-protected on demo.
 */
export class DataStack extends Stack implements DataApiDatabase {
  /** Target of every stage bucket's server access logs. */
  readonly accessLogsBucket: CdlBucket;
  /** Drop zone for presigned batch uploads; objects expire after 30 days. */
  readonly ingestBucket: CdlBucket;
  /** Preservation masters (versioned), keyed by file-set pairtree. */
  readonly mastersBucket: CdlBucket;
  /** Pyramid TIFFs and other derivatives: the IIIF image source. */
  readonly derivativesBucket: CdlBucket;
  /** Exports (expiring after 30 days) and batch reports. */
  readonly artifactsBucket: CdlBucket;
  /**
   * Streams, caption tracks and download copies (S16, ADR 0032), read by any CloudFront
   * distribution of this account through origin access control.
   */
  readonly mediaBucket: CdlBucket;
  readonly cluster: rds.DatabaseCluster;
  readonly databaseName = DATABASE_NAME;
  readonly migrator: CdlFunction;
  /** Later slices make their API functions `executeAfter` this, so code never meets an old schema. */
  readonly migrationTrigger: triggers.Trigger;
  /** Staff sign-in (ADR 0005): the user pool, its admin/editor/viewer groups and the UI client. */
  readonly users: CdlUserPool;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, { ...props, terminationProtection: props.stage.terminationProtection });
    const { stage, alarmTopic } = props;

    this.accessLogsBucket = CdlBucket.forAccessLogs(this, 'AccessLogsBucket', stage);
    Validations.of(this.accessLogsBucket).acknowledge({
      id: 'AwsSolutions-S1',
      reason: 'This is the server access log bucket; logging it into itself would loop.',
    });
    const logsFor = (prefix: string) => ({ bucket: this.accessLogsBucket, prefix: `${prefix}/` });

    this.ingestBucket = new CdlBucket(this, 'IngestBucket', {
      stage,
      purpose: 'ingest',
      expireAfterDays: 30,
      serverAccessLogs: logsFor('ingest'),
    });
    this.ingestBucket.addCorsRule({
      allowedMethods: [s3.HttpMethods.PUT],
      allowedOrigins: ingestUploadOrigins(stage),
      // The presigned URLs sign content-type (ADR 0023); browsers set Content-Length themselves.
      allowedHeaders: ['content-type'],
      exposedHeaders: ['ETag'],
      maxAge: 3600,
    });
    this.mastersBucket = new CdlBucket(this, 'MastersBucket', {
      stage,
      purpose: 'masters',
      versioned: true,
      serverAccessLogs: logsFor('masters'),
    });
    this.derivativesBucket = new CdlBucket(this, 'DerivativesBucket', {
      stage,
      purpose: 'derivatives',
      serverAccessLogs: logsFor('derivatives'),
    });
    this.artifactsBucket = new CdlBucket(this, 'ArtifactsBucket', {
      stage,
      purpose: 'artifacts',
      serverAccessLogs: logsFor('artifacts'),
    });
    this.artifactsBucket.addLifecycleRule({
      id: 'expire-exports',
      prefix: 'exports/',
      expiration: Duration.days(EXPORT_RETENTION_DAYS),
    });
    this.mediaBucket = this.createMediaBucket(stage, logsFor('media'));

    // aws-cdk-lib's Vpc does not satisfy its own IVpc under exactOptionalPropertyTypes
    // (`vpnGatewayId?: string` vs `string | undefined`); the object is the same.
    const vpc = props.vpc as unknown as ec2.IVpc;

    // Lambdas reach the cluster only through the Data API, never over the network: no ingress
    // rules and no egress.
    const securityGroup = new ec2.SecurityGroup(this, 'ClusterSecurityGroup', {
      vpc,
      securityGroupName: resourceName(stage, 'aurora'),
      description: `Aurora ${stage.prefix}: no ingress, reached through the RDS Data API only`,
      allowAllOutbound: false,
    });

    const subnetGroup = new rds.SubnetGroup(this, 'SubnetGroup', {
      vpc,
      subnetGroupName: resourceName(stage, 'aurora'),
      description: `Aurora ${stage.prefix}: isolated subnets`,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      removalPolicy: stage.removalPolicy,
    });

    this.cluster = new rds.DatabaseCluster(this, 'Cluster', {
      engine: rds.DatabaseClusterEngine.auroraPostgres({ version: AURORA_ENGINE_VERSION }),
      clusterIdentifier: resourceName(stage, 'aurora'),
      defaultDatabaseName: DATABASE_NAME,
      credentials: rds.Credentials.fromGeneratedSecret('cdl_admin', {
        secretName: `${stage.prefix}/aurora/admin`,
      }),
      writer: rds.ClusterInstance.serverlessV2('Writer', {
        instanceIdentifier: resourceName(stage, 'aurora-writer'),
        publiclyAccessible: false,
        // Minor upgrades go through code (AURORA_ENGINE_VERSION), so the template and the
        // running engine never disagree.
        autoMinorVersionUpgrade: false,
      }),
      serverlessV2MinCapacity: stage.aurora.minAcu,
      serverlessV2MaxCapacity: stage.aurora.maxAcu,
      // A cluster with a floor above 0 ACU never pauses; RDS keeps no auto-pause setting then.
      ...(stage.aurora.minAcu === 0
        ? { serverlessV2AutoPauseDuration: Duration.seconds(stage.aurora.autoPauseSeconds) }
        : {}),
      enableDataApi: true,
      storageEncrypted: true,
      iamAuthentication: false,
      vpc,
      subnetGroup,
      securityGroups: [securityGroup],
      backup: { retention: Duration.days(stage.aurora.backupRetentionDays) },
      deletionProtection: stage.terminationProtection,
      removalPolicy: stage.removalPolicy,
      copyTagsToSnapshot: true,
    });

    this.migrator = new CdlFunction(this, 'Migrator', {
      stage,
      name: 'migrator',
      description: `Applies SQL migrations and coded-term seeds to ${stage.prefix} (Data API)`,
      entry: join(REPO_ROOT, 'packages/db/src/lambda/migrator.ts'),
      memorySize: 512,
      timeout: Duration.minutes(5),
      // Never two migrators at once, whatever invokes it.
      reservedConcurrentExecutions: 1,
      environment: dataApiEnvironment(this),
      alarmTopic,
      // The SQL migrations travel next to the bundle; the handler reads ./migrations.
      commandHooks: {
        beforeBundling: () => [],
        beforeInstall: () => [],
        afterBundling: (inputDir: string, outputDir: string) => [
          `cp -R "${join(inputDir, 'packages/db/migrations')}" "${join(outputDir, 'migrations')}"`,
        ],
      },
    });
    grantDataApiAccess(this, this.migrator.function);

    // Runs after the cluster and its writer exist, on the first deploy and whenever the bundle
    // (code, migrations or seeds) or its configuration changes. Later slices make their API
    // functions depend on it (executeBefore) so they never run against an old schema.
    this.migrationTrigger = new triggers.Trigger(this, 'MigrateOnDeploy', {
      handler: this.migrator.function,
      executeAfter: [this.cluster],
      executeOnHandlerChange: true,
      timeout: Duration.minutes(5),
    });
    ownProviderLogGroup(this, stage, {
      providerId: 'AWSCDK.TriggerCustomResourceProviderCustomResourceProvider',
      id: 'TriggerProviderLogs',
      name: 'trigger',
    });

    this.users = new CdlUserPool(this, 'Users', { stage });

    this.addNagSuppressions(stage);

    for (const [name, bucket] of [
      ['AccessLogsBucketName', this.accessLogsBucket],
      ['IngestBucketName', this.ingestBucket],
      ['MastersBucketName', this.mastersBucket],
      ['DerivativesBucketName', this.derivativesBucket],
      ['ArtifactsBucketName', this.artifactsBucket],
      ['MediaBucketName', this.mediaBucket],
    ] as const) {
      new CfnOutput(this, name, { value: bucket.bucketName });
    }
    new CfnOutput(this, 'ClusterArn', { value: this.cluster.clusterArn });
    new CfnOutput(this, 'ClusterIdentifier', { value: this.cluster.clusterIdentifier });
    new CfnOutput(this, 'SecretArn', {
      value: dataApiEnvironment(this)['CDL_DB_SECRET_ARN'] ?? '',
    });
    new CfnOutput(this, 'DatabaseName', { value: DATABASE_NAME });
    new CfnOutput(this, 'MigratorFunctionName', { value: this.migrator.function.functionName });
    new CfnOutput(this, 'UserPoolId', { value: this.users.userPool.userPoolId });
    new CfnOutput(this, 'UserPoolArn', { value: this.users.userPool.userPoolArn });
    new CfnOutput(this, 'UserPoolProviderUrl', {
      value: this.users.userPool.userPoolProviderUrl,
    });
    new CfnOutput(this, 'AdminUiClientId', { value: this.users.adminUiClient.userPoolClientId });
  }

  /**
   * The media bucket (ADR 0032). The Edge stack's distribution reads it through OAC, but naming
   * that distribution here would be the cross-stack cycle of ADR 0016, so the policy lets any
   * CloudFront distribution of this account read `media/*`: whoever could create one can
   * already read the bucket directly. Browsers fetch the files from the public site's origin,
   * so S3 answers CORS preflights (the distribution adds the CORS headers to every response).
   */
  private createMediaBucket(
    stage: StageConfig,
    serverAccessLogs: { bucket: CdlBucket; prefix: string },
  ): CdlBucket {
    const bucket = new CdlBucket(this, 'MediaBucket', {
      stage,
      purpose: 'media',
      serverAccessLogs,
    });
    bucket.addCorsRule({
      allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.HEAD],
      allowedOrigins: ['*'],
      allowedHeaders: ['*'],
      exposedHeaders: ['Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag'],
      maxAge: 86400,
    });
    bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowAccountCloudFrontReadMedia',
        principals: [new iam.ServicePrincipal('cloudfront.amazonaws.com')],
        actions: ['s3:GetObject'],
        resources: [bucket.arnForObjects(`${MEDIA_PREFIX}*`)],
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: {
            'aws:SourceArn': `arn:${this.partition}:cloudfront::${this.account}:distribution/*`,
          },
        },
      }),
    );
    return bucket;
  }

  private addNagSuppressions(stage: StageConfig): void {
    // `cluster.secret` is the attachment; the CfnSecret lives under the DatabaseSecret child.
    const secret = this.cluster.node.tryFindChild('Secret');
    if (secret !== undefined) {
      Validations.of(secret).acknowledge({
        id: 'AwsSolutions::AwsSolutions-SMG4',
        reason:
          'No automatic rotation (ADR 0018): a rotation Lambda would need VPC access to the ' +
          'cluster plus a Secrets Manager endpoint or NAT, which the no-NAT design avoids. ' +
          'Only the Data API reads the secret.',
      });
    }
    const cluster = Validations.of(this.cluster);
    cluster.acknowledge({
      id: 'AwsSolutions::AwsSolutions-RDS6',
      reason: 'Clients use the Data API with the Secrets Manager secret, not IAM database auth.',
    });
    cluster.acknowledge({
      id: 'AwsSolutions::AwsSolutions-RDS11',
      reason: 'The default port is unreachable: no ingress rules, isolated subnets, Data API only.',
    });
    if (!stage.terminationProtection) {
      cluster.acknowledge({
        id: 'AwsSolutions::AwsSolutions-RDS10',
        reason: `Stage ${stage.name} is disposable (removal policy DESTROY); demo is protected.`,
      });
    }
  }
}
