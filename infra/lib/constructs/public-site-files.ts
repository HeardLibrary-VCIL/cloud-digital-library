import {
  AssetHashType,
  DefaultStackSynthesizer,
  DockerImage,
  Duration,
  Stack,
  Validations,
} from 'aws-cdk-lib';
import type * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import { Construct } from 'constructs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StageConfig } from '../stages.js';
import type { CdlBucket } from './cdl-bucket.js';
import { REPO_ROOT } from './cdl-function.js';

const SITE_DIR = join(REPO_ROOT, 'packages/public-ui');

/** What the site's link-preview card says: `index.html`'s title and Open Graph tags. */
export interface PublicSitePreview {
  readonly site: Record<string, unknown>;
  readonly theme: Record<string, unknown>;
  readonly previewImage?: string | undefined;
}

/**
 * The public site build as an asset: `vite build` runs locally at synth time (no Docker), straight
 * into CDK's asset staging directory, with the deployment's `site.json` and `theme.json` (and
 * preview image) for the site-wide link-preview card in `index.html`
 * (`packages/public-ui/scripts/preview-card.ts`). Hashed by its output, so a new card or a new
 * build is a new asset. Tests that skip bundling never run it.
 */
export function publicSiteBuild(preview: PublicSitePreview): s3deploy.ISource {
  return s3deploy.Source.asset(SITE_DIR, {
    exclude: ['node_modules', 'dist', 'coverage', 'test'],
    assetHashType: AssetHashType.OUTPUT,
    bundling: {
      // Required by the API, never pulled: local bundling always succeeds or throws.
      image: DockerImage.fromRegistry('scratch'),
      local: {
        tryBundle(outputDir: string): boolean {
          const files = mkdtempSync(join(tmpdir(), 'cdl-public-site-'));
          try {
            writeFileSync(join(files, 'site.json'), JSON.stringify(preview.site));
            writeFileSync(join(files, 'theme.json'), JSON.stringify(preview.theme));
            execFileSync('npx', ['vite', 'build', '--outDir', outputDir, '--emptyOutDir'], {
              cwd: SITE_DIR,
              stdio: ['ignore', 'inherit', 'inherit'],
              env: {
                ...process.env,
                NODE_ENV: 'production',
                PUBLIC_UI_SITE: join(files, 'site.json'),
                PUBLIC_UI_THEME: join(files, 'theme.json'),
                ...(preview.previewImage !== undefined
                  ? { PUBLIC_UI_PREVIEW_IMAGE: preview.previewImage }
                  : {}),
              },
            });
          } finally {
            rmSync(files, { recursive: true, force: true });
          }
          return true;
        },
      },
    },
  });
}

export interface PublicSiteFilesProps {
  readonly stage: StageConfig;
  readonly bucket: CdlBucket;
  readonly distribution: cloudfront.IDistribution;
  /** Written as `/config.json` (`packages/public-ui/src/config/config.ts`). */
  readonly config: { readonly apiBaseUrl: string };
  /** Written as `/site.json`; `{}` gives the site's defaults. */
  readonly site: Record<string, unknown>;
  /** Written as `/theme.json`; `{}` gives the default look. */
  readonly theme: Record<string, unknown>;
  readonly previewImage?: string;
  /** Defaults to `publicSiteBuild()`; tests pass a fixture. */
  readonly source?: s3deploy.ISource;
}

/**
 * Deploys the public site into its bucket: hashed `assets/*` first (cached for a year,
 * immutable, and kept on later deploys so a page already open can still load its lazy chunks),
 * then `index.html`, `config.json`, `site.json`, `theme.json`, `robots.txt` and the other root
 * files (always revalidated, stale ones pruned), then a CloudFront invalidation. The deployment
 * Lambda logs to a stage-owned log group and may not create log groups.
 */
export class PublicSiteFiles extends Construct {
  readonly assets: s3deploy.BucketDeployment;
  readonly root: s3deploy.BucketDeployment;

  constructor(scope: Construct, id: string, props: PublicSiteFilesProps) {
    super(scope, id);
    const { stage, bucket, distribution } = props;
    const source =
      props.source ??
      publicSiteBuild({ site: props.site, theme: props.theme, previewImage: props.previewImage });

    const logGroup = new logs.LogGroup(this, 'DeploymentLogs', {
      logGroupName: `/${stage.prefix}/custom-resource/public-site-deployment`,
      retention: stage.logRetention,
      removalPolicy: stage.removalPolicy,
    });
    const role = new iam.Role(this, 'DeploymentRole', {
      description: `Deploys the public site into ${bucket.literalName}`,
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
    } as const;

    this.assets = new s3deploy.BucketDeployment(this, 'Assets', {
      ...common,
      sources: [source],
      include: ['assets/*'],
      exclude: ['*'],
      prune: false,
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
        // Always present, so the site's startup fetches never meet a 404.
        s3deploy.Source.jsonData('site.json', props.site),
        s3deploy.Source.jsonData('theme.json', props.theme),
      ],
      exclude: ['assets/*'],
      prune: true,
      cacheControl: [s3deploy.CacheControl.noCache()],
      distribution,
      distributionPaths: ['/*'],
    });
    // The new index.html must never reference assets that are not there yet.
    this.root.node.addDependency(this.assets);

    const stack = Stack.of(this);
    const assetBucket = `cdk-${DefaultStackSynthesizer.DEFAULT_QUALIFIER}-assets-${stack.account}-${stack.region}`;
    const bucketId = stack.getLogicalId(bucket.node.defaultChild as s3.CfnBucket);
    Validations.of(role).acknowledge(
      {
        id: `AwsSolutions-IAM5[Resource::arn:${stack.partition}:s3:::${assetBucket}/*]`,
        reason: 'CDK BucketDeployment grant: reads the site build from the CDK asset bucket.',
      },
      {
        id: `AwsSolutions-IAM5[Resource::<${bucketId}.Arn>/*]`,
        reason: 'Writes and prunes the files of the public site bucket, which holds nothing else.',
      },
      ...['s3:GetObject*', 's3:GetBucket*', 's3:List*', 's3:DeleteObject*', 's3:Abort*'].map(
        (action) => ({
          id: `AwsSolutions-IAM5[Action::${action}]`,
          reason:
            'CDK BucketDeployment grant (read on the asset bucket, read/write on the site ' +
            'bucket): s3 sync needs these action families.',
        }),
      ),
      {
        id: 'AwsSolutions-IAM5[Resource::*]',
        reason:
          'cloudfront:CreateInvalidation/GetInvalidation for the site distribution; CDK grants ' +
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
