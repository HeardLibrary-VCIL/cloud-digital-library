import { RemovalPolicy } from 'aws-cdk-lib';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import { findDeploymentTarget, PLACEHOLDER_TARGET } from './deployment-target.js';

/**
 * Deployment stages (build plan §6.9). Each stage deploys to the account and region of its
 * deployment target (`deployment-target.ts`): the gitignored `cdl.local.json` or CDL_AWS_*
 * variables, which the scripts read too (`aws-guard.sh` insists the target profile resolves to
 * the target account). With no target configured the app still synthesizes, for the placeholder
 * account 123456789012, so a fresh clone can run `npm run verify`; deploying that fails.
 *
 * `share` is a second long-lived stage of kind `demo` (same retention, protection and sign-in
 * rules) with its own URLs, content and staff, for testers, so they never touch `demo`.
 */

/** Value of the `Project` tag and the first segment of every resource name. */
export const PROJECT = 'cdl';

export type StageKind = 'dev' | 'test' | 'demo';

export interface StageConfig {
  /** Stage name as passed with `-c stage=...`, e.g. `dev-mz`, `test`, `demo`, `share`. */
  readonly name: string;
  readonly kind: StageKind;
  readonly env: { readonly account: string; readonly region: string };
  /** Value of the `Owner` tag. */
  readonly owner: string;
  /** Prefix for physical resource names: `cdl-<stage>`. */
  readonly prefix: string;
  readonly vpcCidr: string;
  /** Removal policy for stage-owned data and logs. */
  readonly removalPolicy: RemovalPolicy;
  /** Whether S3 buckets empty themselves on stack deletion (dev only). */
  readonly autoDeleteObjects: boolean;
  readonly logRetention: RetentionDays;
  readonly stepFunctionsLogLevel: 'ALL' | 'ERROR';
  readonly aurora: {
    readonly minAcu: number;
    readonly maxAcu: number;
    /** Idle seconds before the cluster pauses; applies only when `minAcu` is 0. */
    readonly autoPauseSeconds: number;
    readonly backupRetentionDays: number;
  };
  /**
   * The content embedder's SQS `maxConcurrency` (ADR 0040): instances embedding at once, each one
   * image at a time (~1.8-2.1 images/s on demo, one Nova request per image).
   */
  readonly contentEmbedderConcurrency: number;
  /** Admin API stage throttling (build plan §6.10: 20 rps, burst 40; ADR 0019). */
  readonly adminApiThrottle: { readonly rateLimit: number; readonly burstLimit: number };
  readonly alarmsEnabled: boolean;
  /** Termination protection for stateful stacks. */
  readonly terminationProtection: boolean;
  readonly budget: {
    readonly monthlyLimitUsd: number;
    /** Percent-of-limit thresholds for ACTUAL spend alerts. */
    readonly actualThresholdsPercent: readonly number[];
    /** Percent-of-limit threshold for the FORECASTED spend alert. */
    readonly forecastThresholdPercent: number;
  };
  /** Optional email subscribed to the alarm topic and the budget alerts. */
  readonly alarmEmail?: string;
}

/** `dev-<name>`: lowercase, starts with a letter, at most 12 characters. */
const DEV_STAGE = /^dev-([a-z][a-z0-9]{0,11})$/;
const OWNER = /^[A-Za-z0-9 _.:/=+\-@]{1,256}$/;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * Embedder instances on `demo`: ~25 images/s (load test: 1.8 images/s per instance), at most
 * ~29/s (2.1/s at 0.48 s per image), under Nova MME's 2,000 requests a minute (33/s), which is
 * per account and region. `share` and dev stages deploy to the same account and keep 2, so all of
 * them at full speed stay near the quota; Bedrock throttling is retried (SDK, then SQS).
 */
const DEMO_EMBEDDER_CONCURRENCY = 14;
const EMBEDDER_CONCURRENCY = 2;

/**
 * Admin API throttling. `demo` takes 60 rps (burst 120) while the 100k-500k load test drives it
 * at ~40 rps (internal load-test report P3.9); every other stage keeps §6.10's 20 rps, burst 40.
 */
const DEMO_ADMIN_API_THROTTLE = { rateLimit: 60, burstLimit: 120 } as const;
const ADMIN_API_THROTTLE = { rateLimit: 20, burstLimit: 40 } as const;

/**
 * Aurora's ceiling on `demo`: 16 ACU for the 100k-500k load test (internal load-test report P3.8; set in
 * the console on 2026-11-04 first). `share`, also of kind `demo`, keeps 4.
 */
const DEMO_MAX_ACU = 16;

const BUDGET = {
  monthlyLimitUsd: 100,
  actualThresholdsPercent: [50, 80, 100],
  forecastThresholdPercent: 100,
} as const;

export interface StageOptions {
  readonly owner?: string | undefined;
  readonly alarmEmail?: string | undefined;
}

/** The long-lived stages of kind `demo`. */
const DEMO_STAGES: readonly string[] = ['demo', 'share'];

export function isValidStageName(name: string): boolean {
  return name === 'test' || DEMO_STAGES.includes(name) || DEV_STAGE.test(name);
}

/** The kind of a valid stage name: `dev-<name>` is dev, `demo` and `share` are demo. */
export function stageKind(name: string): StageKind {
  if (DEV_STAGE.test(name)) return 'dev';
  return DEMO_STAGES.includes(name) ? 'demo' : 'test';
}

/** Physical name for a stage resource: `cdl-<stage>-<suffix>`. */
export function resourceName(stage: Pick<StageConfig, 'prefix'>, suffix: string): string {
  return `${stage.prefix}-${suffix}`;
}

/** Tags applied to every resource of a stage (build plan §6.9 shared-account hygiene). */
export function stageTags(stage: Pick<StageConfig, 'name' | 'owner'>): Record<string, string> {
  return { Project: PROJECT, Stage: stage.name, Owner: stage.owner };
}

/** CloudFormation stack name: `Cdl-<stage>-<Name>`. */
export function stackName(stage: Pick<StageConfig, 'name'>, name: string): string {
  return `Cdl-${stage.name}-${name}`;
}

export function resolveStage(name: string | undefined, options: StageOptions = {}): StageConfig {
  if (name === undefined || name === '') {
    throw new Error(
      'No stage selected. Pass -c stage=dev-<name> (e.g. dev-mz), -c stage=test, demo or share.',
    );
  }
  if (!isValidStageName(name)) {
    throw new Error(
      `Invalid stage "${name}". Use dev-<name> (lowercase letters/digits, starting with a letter, ` +
        'at most 12 characters), test, demo or share.',
    );
  }

  const devName = DEV_STAGE.exec(name)?.[1];
  const kind = stageKind(name);

  const owner = options.owner ?? devName ?? 'cdl-team';
  if (!OWNER.test(owner)) {
    throw new Error(`Invalid owner "${owner}": it must be a valid AWS tag value.`);
  }
  if (options.alarmEmail !== undefined && !EMAIL.test(options.alarmEmail)) {
    throw new Error(`Invalid alarmEmail "${options.alarmEmail}".`);
  }

  const target = findDeploymentTarget(name) ?? PLACEHOLDER_TARGET;
  const common = {
    name,
    kind,
    env: { account: target.account, region: target.region },
    owner,
    prefix: `${PROJECT}-${name}`,
    vpcCidr: '10.40.0.0/16',
    budget: BUDGET,
    contentEmbedderConcurrency: name === 'demo' ? DEMO_EMBEDDER_CONCURRENCY : EMBEDDER_CONCURRENCY,
    adminApiThrottle: name === 'demo' ? DEMO_ADMIN_API_THROTTLE : ADMIN_API_THROTTLE,
    ...(options.alarmEmail !== undefined ? { alarmEmail: options.alarmEmail } : {}),
  };

  switch (kind) {
    case 'dev':
      return {
        ...common,
        removalPolicy: RemovalPolicy.DESTROY,
        autoDeleteObjects: true,
        logRetention: RetentionDays.TWO_WEEKS,
        stepFunctionsLogLevel: 'ALL',
        aurora: { minAcu: 0, maxAcu: 2, autoPauseSeconds: 600, backupRetentionDays: 1 },
        alarmsEnabled: false,
        terminationProtection: false,
      };
    case 'test':
      return {
        ...common,
        removalPolicy: RemovalPolicy.DESTROY,
        autoDeleteObjects: false,
        logRetention: RetentionDays.TWO_WEEKS,
        stepFunctionsLogLevel: 'ALL',
        aurora: { minAcu: 0, maxAcu: 2, autoPauseSeconds: 600, backupRetentionDays: 1 },
        alarmsEnabled: true,
        terminationProtection: false,
      };
    case 'demo':
      return {
        ...common,
        removalPolicy: RemovalPolicy.RETAIN,
        autoDeleteObjects: false,
        logRetention: RetentionDays.ONE_MONTH,
        stepFunctionsLogLevel: 'ERROR',
        aurora: {
          minAcu: 0,
          maxAcu: name === 'demo' ? DEMO_MAX_ACU : 4,
          autoPauseSeconds: 3600,
          backupRetentionDays: 7,
        },
        alarmsEnabled: true,
        terminationProtection: true,
      };
  }
}
