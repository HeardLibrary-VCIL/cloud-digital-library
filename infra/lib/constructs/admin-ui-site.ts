import { DefaultStackSynthesizer, DockerImage, Duration, Stack, Validations } from 'aws-cdk-lib';
import type * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import { Construct } from 'constructs';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StageConfig } from '../stages.js';
import type { CdlBucket } from './cdl-bucket.js';
import { REPO_ROOT } from './cdl-function.js';

const UI_DIR = join(REPO_ROOT, 'packages/admin-ui');

/** The UI's runtime configuration, written next to it as `/config.json` (`UiConfig` in the UI). */
export interface AdminUiConfig {
  readonly stage: string;
  readonly region: string;
  readonly userPoolId: string;
  readonly clientId: string;
  readonly cognitoDomain: string;
}

/**
 * Optional branding of this deployment (name, logo, colours, fonts), in
 * `infra/ui-theme.json`: deployed as the stage's `/theme.json`, which the UI reads at startup
 * (`packages/admin-ui/src/theme/theme.ts` documents and validates the format). Without the
 * file the stage serves `{}` and the UI uses its default look.
 */
export const UI_THEME_FILE = join(REPO_ROOT, 'infra', 'ui-theme.json');

export function readUiTheme(file = UI_THEME_FILE): Record<string, unknown> | undefined {
  if (!existsSync(file)) return undefined;
  const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${file}: must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

/**
 * The staff UI build as an asset: `vite build` runs locally at synth time (no Docker), straight
 * into CDK's asset staging directory. Tests that skip bundling never run it.
 */
export function adminUiBuild(): s3deploy.ISource {
  return s3deploy.Source.asset(UI_DIR, {
    exclude: ['node_modules', 'dist', 'coverage', 'test'],
    bundling: {
      // Required by the API, never pulled: local bundling always succeeds or throws.
      image: DockerImage.fromRegistry('scratch'),
      local: {
        tryBundle(outputDir: string): boolean {
          execFileSync('npx', ['vite', 'build', '--outDir', outputDir, '--emptyOutDir'], {
            cwd: UI_DIR,
            stdio: ['ignore', 'inherit', 'inherit'],
            env: { ...process.env, NODE_ENV: 'production' },
          });
          return true;
        },
      },
    },
  });
}

export interface AdminUiSiteProps {
  readonly stage: StageConfig;
  readonly bucket: CdlBucket;
  readonly distribution: cloudfront.IDistribution;
  readonly config: AdminUiConfig;
  /** Written as `/theme.json` (see `readUiTheme`); `{}` without one. */
  readonly theme?: Record<string, unknown> | undefined;
  /** Defaults to `adminUiBuild()`; tests pass a fixture. */
  readonly source?: s3deploy.ISource;
}

/**
 * Deploys the staff UI into the stage's `ui` bucket (build plan §6.2 `StaticSite`): hashed
 * `assets/*` first (cached for a year, immutable), then `index.html`, `config.json`,
 * `theme.json` and the other root files (always revalidated), then a CloudFront
 * invalidation. Old assets are pruned. The deployment Lambda logs to a stage-owned log group
 * and may not create log groups.
 */
export class AdminUiSite extends Construct {
  readonly assets: s3deploy.BucketDeployment;
  readonly root: s3deploy.BucketDeployment;

  constructor(scope: Construct, id: string, props: AdminUiSiteProps) {
    super(scope, id);
    const { stage, bucket, distribution } = props;
    const source = props.source ?? adminUiBuild();

    const logGroup = new logs.LogGroup(this, 'DeploymentLogs', {
      logGroupName: `/${stage.prefix}/custom-resource/ui-deployment`,
      retention: stage.logRetention,
      removalPolicy: stage.removalPolicy,
    });
    const role = new iam.Role(this, 'DeploymentRole', {
      description: `Deploys the staff UI into ${bucket.literalName}`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      inlinePolicies: {
        WriteOwnLogGroup: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
              resources: [logGroup.logGroupArn],
            }),
          ],
        }),
      },
    });

    const common = {
      // `Bucket` implements `IBucket.isWebsite?: boolean` as a `boolean | undefined` getter,
      // which exactOptionalPropertyTypes rejects; the cast is sound.
      destinationBucket: bucket as s3.IBucket,
      role,
      logGroup,
      memoryLimit: 512,
      prune: true,
    } as const;

    this.assets = new s3deploy.BucketDeployment(this, 'Assets', {
      ...common,
      sources: [source],
      include: ['assets/*'],
      exclude: ['*'],
      cacheControl: [
        s3deploy.CacheControl.setPublic(),
        s3deploy.CacheControl.maxAge(Duration.days(365)),
        s3deploy.CacheControl.immutable(),
      ],
    });
    this.root = new s3deploy.BucketDeployment(this, 'Root', {
      ...common,
      sources: [
        source,
        s3deploy.Source.jsonData('config.json', props.config),
        // Always present (`{}`: the default look), so the UI's startup fetch never logs a 403.
        s3deploy.Source.jsonData('theme.json', props.theme ?? {}),
      ],
      exclude: ['assets/*'],
      cacheControl: [s3deploy.CacheControl.noCache()],
      distribution,
      distributionPaths: ['/*'],
    });
    // The new index.html must never reference assets that are not there yet.
    this.root.node.addDependency(this.assets);

    const stack = Stack.of(this);
    const assetBucket = `cdk-${DefaultStackSynthesizer.DEFAULT_QUALIFIER}-assets-${stack.account}-${stack.region}`;
    const uiBucketId = stack.getLogicalId(bucket.node.defaultChild as s3.CfnBucket);
    Validations.of(role).acknowledge(
      {
        id: `AwsSolutions-IAM5[Resource::arn:${stack.partition}:s3:::${assetBucket}/*]`,
        reason: 'CDK BucketDeployment grant: reads the UI build from the CDK asset bucket.',
      },
      {
        id: `AwsSolutions-IAM5[Resource::<${uiBucketId}.Arn>/*]`,
        reason: 'Writes and prunes the UI files of the ui bucket, which holds nothing else.',
      },
      ...['s3:GetObject*', 's3:GetBucket*', 's3:List*', 's3:DeleteObject*', 's3:Abort*'].map(
        (action) => ({
          id: `AwsSolutions-IAM5[Action::${action}]`,
          reason:
            'CDK BucketDeployment grant (read on the asset bucket, read/write on the ui ' +
            'bucket): s3 sync needs these action families.',
        }),
      ),
      {
        id: 'AwsSolutions-IAM5[Resource::*]',
        reason:
          'cloudfront:CreateInvalidation/GetInvalidation for the UI distribution; CDK grants ' +
          'them on "*" (BucketDeployment).',
      },
    );
    // The CDK-managed deployment function (one per stack) runs CDK's own Python handler.
    for (const child of stack.node.children) {
      if (child.node.id.startsWith('Custom::CDKBucketDeployment')) {
        Validations.of(child).acknowledge({
          id: 'AwsSolutions-L1',
          reason:
            'CDK BucketDeployment pins the Python runtime its handler is built and tested for.',
        });
      }
    }
  }
}
