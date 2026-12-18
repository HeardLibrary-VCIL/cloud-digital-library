import { Duration, Validations, type Size } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import type * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';
import { fileURLToPath } from 'node:url';
import { PROJECT, resourceName, type StageConfig } from '../stages.js';

/** The npm workspace root: the NodejsFunction project root and lock file location. */
export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** Lets esbuild's ESM output `require()` the CommonJS dependencies it bundles. */
const ESM_REQUIRE_BANNER =
  "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);";

export interface CdlFunctionProps {
  readonly stage: StageConfig;
  /** Short name: the function is `cdl-<stage>-<name>`, its logs `/cdl-<stage>/lambda/<name>`. */
  readonly name: string;
  readonly description: string;
  /** Absolute path of the TypeScript entry point; it must export `handler`. */
  readonly entry: string;
  readonly memorySize: number;
  readonly timeout: Duration;
  readonly environment?: Record<string, string>;
  /** Modules to leave out of the bundle (in addition to the runtime's `@aws-sdk/*`). */
  readonly externalModules?: readonly string[];
  /**
   * Bundles the AWS SDK instead of using the runtime's, for APIs newer than the SDK the runtime
   * ships (MediaConvert `Probe`).
   */
  readonly bundleAwsSdk?: boolean;
  readonly commandHooks?: nodejs.ICommandHooks;
  readonly reservedConcurrentExecutions?: number;
  /** /tmp size (512 MiB by default, at most 10 GiB). */
  readonly ephemeralStorageSize?: Size;
  /** Topic the error alarm notifies when the stage has alarms enabled. */
  readonly alarmTopic: sns.ITopic;
}

/**
 * The stage's standard Lambda function (build plan §6.2): Node.js 24 on arm64, bundled locally
 * with esbuild (no Docker) as minified ESM with source maps, JSON logs in a stage-owned log
 * group with retention, X-Ray tracing, Powertools environment, and an error alarm.
 *
 * The execution role may write to its own log group only. It cannot create log groups, so
 * nothing re-creates `/aws/lambda/...` groups without retention or after `cdk destroy`. The AWS
 * SDK v3 comes from the runtime and is not bundled, unless `bundleAwsSdk` asks for it.
 */
export class CdlFunction extends Construct {
  readonly function: nodejs.NodejsFunction;
  readonly role: iam.Role;
  readonly logGroup: logs.LogGroup;
  readonly errorAlarm: cloudwatch.Alarm;

  constructor(scope: Construct, id: string, props: CdlFunctionProps) {
    super(scope, id);
    const { stage, name } = props;
    const functionName = resourceName(stage, name);

    this.logGroup = new logs.LogGroup(this, 'Logs', {
      logGroupName: `/${stage.prefix}/lambda/${name}`,
      retention: stage.logRetention,
      removalPolicy: stage.removalPolicy,
    });

    // Unnamed on purpose: re-creating a role under the same name (e.g. after a rollback) hits
    // IAM propagation delays ("role cannot be assumed by Lambda"). Tags identify it instead.
    this.role = new iam.Role(this, 'Role', {
      description: `Execution role of ${functionName}`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      inlinePolicies: {
        WriteOwnLogGroup: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
              resources: [this.logGroup.logGroupArn],
            }),
          ],
        }),
      },
    });

    this.function = new nodejs.NodejsFunction(this, 'Function', {
      functionName,
      description: props.description,
      entry: props.entry,
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: props.memorySize,
      timeout: props.timeout,
      role: this.role,
      logGroup: this.logGroup,
      loggingFormat: lambda.LoggingFormat.JSON,
      applicationLogLevelV2: lambda.ApplicationLogLevel.INFO,
      systemLogLevelV2: lambda.SystemLogLevel.WARN,
      tracing: lambda.Tracing.ACTIVE,
      ...(props.reservedConcurrentExecutions !== undefined
        ? { reservedConcurrentExecutions: props.reservedConcurrentExecutions }
        : {}),
      ...(props.ephemeralStorageSize !== undefined
        ? { ephemeralStorageSize: props.ephemeralStorageSize }
        : {}),
      environment: {
        NODE_OPTIONS: '--enable-source-maps',
        POWERTOOLS_SERVICE_NAME: name,
        POWERTOOLS_METRICS_NAMESPACE: PROJECT,
        ...props.environment,
      },
      projectRoot: REPO_ROOT,
      depsLockFilePath: `${REPO_ROOT}package-lock.json`,
      bundling: {
        format: nodejs.OutputFormat.ESM,
        target: 'node24',
        mainFields: ['module', 'main'],
        banner: ESM_REQUIRE_BANNER,
        minify: true,
        sourceMap: true,
        sourcesContent: false,
        externalModules: [
          ...(props.bundleAwsSdk === true ? [] : ['@aws-sdk/*']),
          ...(props.externalModules ?? []),
        ],
        forceDockerBundling: false,
        ...(props.commandHooks !== undefined ? { commandHooks: props.commandHooks } : {}),
      },
    });

    Validations.of(this.role).acknowledge({
      id: 'AwsSolutions-IAM5[Resource::*]',
      reason:
        'X-Ray tracing: xray:PutTraceSegments and xray:PutTelemetryRecords support no ' +
        'resource-level permissions, so CDK grants them on "*".',
    });

    // Created in every stage so dashboards look the same everywhere; only stages with alarms
    // enabled (test, demo) notify the alarm topic.
    this.errorAlarm = new cloudwatch.Alarm(this, 'Errors', {
      alarmName: `${functionName}-errors`,
      alarmDescription: `${functionName} reported invocation errors`,
      metric: this.function.metricErrors({
        period: Duration.minutes(5),
        statistic: cloudwatch.Stats.SUM,
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      actionsEnabled: stage.alarmsEnabled,
    });
    this.errorAlarm.addAlarmAction(new actions.SnsAction(props.alarmTopic));
  }
}
