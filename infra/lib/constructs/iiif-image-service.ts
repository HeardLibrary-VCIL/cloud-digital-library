import { Duration, Stack, Validations } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import type * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';
import { readFileSync } from 'node:fs';
import { PYRAMID_PREFIX } from '../../../packages/iiif-image/src/pairtree.js';
import type { StageConfig } from '../stages.js';
import type { CdlBucket } from './cdl-bucket.js';
import { CdlFunction, REPO_ROOT } from './cdl-function.js';

const PACKAGE_DIR = `${REPO_ROOT}packages/iiif-image/`;

/** The sharp version in the lock file, so Lambda gets the same release the tests ran against. */
function sharpVersion(): string {
  const lock = JSON.parse(readFileSync(`${REPO_ROOT}package-lock.json`, 'utf8')) as {
    packages: Record<string, { version?: string } | undefined>;
  };
  const version = lock.packages['node_modules/sharp']?.version;
  if (version === undefined) throw new Error('sharp is missing from package-lock.json');
  return version;
}

/**
 * sharp is a native module: esbuild leaves it external and this hook installs its
 * linux-arm64 (glibc) build next to the bundle, so the artifact runs on Lambda arm64 whatever
 * the build machine is.
 *
 * CDK runs every hook command in its own shell from the project root, so this is one command.
 * npm runs in a fresh temporary directory outside the repository: inside it, npm would treat
 * the workspace root as the project and replace the repository's own node_modules.
 */
export function sharpForLambdaArm64(version: string = sharpVersion()): nodejs.ICommandHooks {
  const npmInstall = [
    'npm install --no-save --no-package-lock --no-audit --no-fund --prefer-offline',
    '--ignore-scripts --os=linux --cpu=arm64 --libc=glibc',
    `sharp@${version}`,
  ].join(' ');
  return {
    beforeBundling: () => [],
    beforeInstall: () => [],
    afterBundling: (_inputDir: string, outputDir: string) => [
      [
        'set -euo pipefail',
        'tmp="$(mktemp -d)"',
        `trap 'rm -rf "$tmp"' EXIT`,
        'cd "$tmp"',
        `printf '{"private":true}' > package.json`,
        npmInstall,
        `mv node_modules "${outputDir}/node_modules"`,
      ].join('; '),
    ],
  };
}

export interface IiifImageServiceProps {
  readonly stage: StageConfig;
  /** Bucket holding the pyramid TIFFs under `pyramids/`. */
  readonly derivatives: CdlBucket;
  readonly alarmTopic: sns.ITopic;
}

/**
 * IIIF Image API 2.1 and 3.0 (build plan §4, §6.4): the vendored serverless-iiif wrapper on
 * iiif-processor, behind a Function URL that only signed callers (CloudFront OAC) can invoke
 * (ADR 0014). It may read pyramids and nothing else.
 */
export class IiifImageService extends Construct {
  readonly function: lambda.IFunction;
  readonly functionUrl: lambda.FunctionUrl;

  constructor(scope: Construct, id: string, props: IiifImageServiceProps) {
    super(scope, id);
    const { stage, derivatives } = props;
    const pyramidsArn = `arn:${Stack.of(this).partition}:s3:::${derivatives.literalName}/${PYRAMID_PREFIX}*`;

    const fn = new CdlFunction(this, 'Function', {
      stage,
      name: 'iiif-image',
      description: 'IIIF Image API 2.1/3.0 (serverless-iiif on iiif-processor)',
      entry: `${PACKAGE_DIR}src/serverless-iiif/index.ts`,
      // Build plan §6.4: 3 GB, 10 s. 3008 MB is the most the sandbox account's Lambda quota
      // allows (CreateFunction rejects more), and serverless-iiif's own default.
      memorySize: 3008,
      timeout: Duration.seconds(10),
      environment: { sourceBucket: derivatives.bucketName },
      externalModules: ['sharp'],
      commandHooks: sharpForLambdaArm64(),
      alarmTopic: props.alarmTopic,
    });
    this.function = fn.function;

    // HeadObject (info.json geometry) and GetObject (tiles) on pyramids only. Without
    // s3:ListBucket a missing key is a 403, which the resolver turns into a 404.
    fn.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadPyramids',
        actions: ['s3:GetObject'],
        // Literal ARN (the bucket name is deterministic) so the policy and its cdk-nag
        // acknowledgement do not depend on a cross-stack token.
        resources: [pyramidsArn],
      }),
    );
    Validations.of(fn.role).acknowledge({
      id: `AwsSolutions-IAM5[Resource::${pyramidsArn}]`,
      reason:
        'Reads any pyramid of the stage: object keys are file-set pairtrees, so the grant is ' +
        'scoped to the pyramids/ prefix of the one derivatives bucket.',
    });
    this.functionUrl = fn.function.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.AWS_IAM,
      invokeMode: lambda.InvokeMode.RESPONSE_STREAM,
    });
  }
}
