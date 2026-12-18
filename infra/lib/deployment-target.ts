import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The deployment target: the AWS account, region and CLI profile a stage deploys to (ADR 0038).
 * It is not committed. Each clone keeps its own in `cdl.local.json` at the repository root
 * (gitignored; copy `cdl.local.example.json`):
 *
 *   { "account": "...", "region": "...", "profile": "...", "ssoSession": "...",
 *     "stages": { "<stage>": { any of the four, for that stage only,
 *                              "publicSite": { "apiBaseUrl"?: "...", "previewImage"?: "..." } } } }
 *
 * Environment variables override the file: CDL_AWS_ACCOUNT, CDL_AWS_REGION, CDL_AWS_PROFILE and
 * CDL_SSO_SESSION; AWS_PROFILE names the profile only when neither CDL_AWS_PROFILE nor the file
 * does, so a shell left on another profile cannot redirect a deploy. CDL_LOCAL_CONFIG points at
 * another file. An empty variable counts as unset.
 *
 * No imports beyond node: the scripts run this file with node (scripts/lib/deployment.sh), so the
 * CDK app and the scripts resolve the target the same way.
 */

export interface DeploymentTarget {
  /** AWS account id the stage deploys to. */
  readonly account: string;
  readonly region: string;
  /** AWS CLI profile the scripts use for that account. */
  readonly profile: string;
  /** SSO session named in "session expired" hints; empty when the profile is not SSO. */
  readonly ssoSession: string;
}

/** Account id in tests and in a synth with no deployment target (AWS's documentation example). */
export const PLACEHOLDER_ACCOUNT = '123456789012';

/** What `cdk synth` uses when no target is configured; deploying it fails on the account check. */
export const PLACEHOLDER_TARGET: DeploymentTarget = {
  account: PLACEHOLDER_ACCOUNT,
  region: 'us-east-1',
  profile: '',
  ssoSession: '',
};

export const LOCAL_CONFIG_FILE = fileURLToPath(new URL('../../cdl.local.json', import.meta.url));

const RULES: Record<keyof DeploymentTarget, RegExp> = {
  account: /^[0-9]{12}$/,
  region: /^[a-z]{2}(-[a-z]+)+-[0-9]$/,
  profile: /^[A-Za-z0-9._-]+$/,
  ssoSession: /^[A-Za-z0-9._-]*$/,
};

const ENV: Record<keyof DeploymentTarget, string> = {
  account: 'CDL_AWS_ACCOUNT',
  region: 'CDL_AWS_REGION',
  profile: 'CDL_AWS_PROFILE',
  ssoSession: 'CDL_SSO_SESSION',
};

export const MISSING_TARGET_MESSAGE =
  'No deployment target. Copy cdl.local.example.json to cdl.local.json and fill in your AWS ' +
  'account id, region and profile (README, "Deploy to your own AWS account"), or set ' +
  'CDL_AWS_ACCOUNT, CDL_AWS_REGION and CDL_AWS_PROFILE.';

export class DeploymentTargetError extends Error {}

export interface TargetSources {
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Path of the local config; defaults to CDL_LOCAL_CONFIG, then `cdl.local.json`. */
  readonly file?: string;
}

type Layer = Partial<Record<keyof DeploymentTarget, unknown>>;

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The local config's path: `sources.file`, else CDL_LOCAL_CONFIG, else `cdl.local.json`. */
function localConfigPath(sources: TargetSources): string {
  const configured = (sources.env ?? process.env)['CDL_LOCAL_CONFIG'];
  return resolve(
    sources.file ??
      (configured === undefined || configured === '' ? LOCAL_CONFIG_FILE : configured),
  );
}

function readLocalConfig(file: string): { base: Layer; stages: Record<string, unknown> } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new DeploymentTargetError(
      `cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const config = objectOf(parsed);
  if (config === undefined) throw new DeploymentTargetError(`${file}: expected a JSON object`);
  const stages = config['stages'] === undefined ? {} : objectOf(config['stages']);
  if (stages === undefined) {
    throw new DeploymentTargetError(`${file}: "stages" must map stage names to objects`);
  }
  return { base: config, stages };
}

/**
 * The target for `stage` (or the file's top level when no stage is given), or undefined when
 * nothing is configured: no local config file and no CDL_AWS_ACCOUNT. Throws a
 * DeploymentTargetError when a configured target is incomplete or invalid.
 */
export function findDeploymentTarget(
  stage?: string,
  sources: TargetSources = {},
): DeploymentTarget | undefined {
  const env = sources.env ?? process.env;
  const variable = (name: string): string | undefined => {
    const value = env[name];
    return value === undefined || value === '' ? undefined : value;
  };
  const file = localConfigPath(sources);
  const local = existsSync(file) ? readLocalConfig(file) : undefined;
  if (local === undefined && variable(ENV.account) === undefined) return undefined;

  let perStage: Layer = {};
  if (stage !== undefined && local?.stages[stage] !== undefined) {
    const value = objectOf(local.stages[stage]);
    if (value === undefined) {
      throw new DeploymentTargetError(`${file}: "stages.${stage}" must be an object`);
    }
    perStage = value;
  }
  const value = (key: keyof DeploymentTarget): unknown => {
    const fromEnv = variable(ENV[key]);
    if (fromEnv !== undefined) return fromEnv;
    if (perStage[key] !== undefined) return perStage[key];
    if (local?.base[key] !== undefined) return local.base[key];
    if (key === 'profile') return variable('AWS_PROFILE');
    if (key === 'ssoSession') return '';
    return undefined;
  };
  const field = (key: keyof DeploymentTarget): string => {
    const raw = value(key);
    if (typeof raw !== 'string' || !RULES[key].test(raw)) {
      const where = local === undefined ? 'the environment' : file;
      throw new DeploymentTargetError(
        `${where}: invalid or missing "${key}" (set it there or in ${ENV[key]})`,
      );
    }
    return raw;
  };
  return {
    account: field('account'),
    region: field('region'),
    profile: field('profile'),
    ssoSession: field('ssoSession'),
  };
}

/**
 * `stages.<stage>.publicSite` of the local config: optional overrides of the URLs a stage's public
 * site uses (`apiBaseUrl`, `previewImage`), for an API other than the stage's own deployed one
 * (which `npm run deploy` reads from the Edge stack's outputs). Empty when there is no file or no
 * entry; `infra/lib/stacks/public-site-stack.ts` validates it.
 */
export function localPublicSite(
  stage: string,
  sources: TargetSources = {},
): { readonly values: Record<string, unknown>; readonly where: string } {
  const file = localConfigPath(sources);
  const where = `${file}: stages.${stage}.publicSite`;
  if (!existsSync(file)) return { values: {}, where };
  const value = objectOf(readLocalConfig(file).stages[stage])?.['publicSite'];
  if (value === undefined) return { values: {}, where };
  const values = objectOf(value);
  if (values === undefined) throw new DeploymentTargetError(`${where} must be an object`);
  return { values, where };
}

/** The target for `stage`; throws a DeploymentTargetError explaining the setup when none. */
export function loadDeploymentTarget(stage?: string, sources?: TargetSources): DeploymentTarget {
  const target = findDeploymentTarget(stage, sources);
  if (target === undefined) throw new DeploymentTargetError(MISSING_TARGET_MESSAGE);
  return target;
}

// `node infra/lib/deployment-target.ts [stage]` prints account, region, profile and SSO session,
// one per line, for scripts/lib/deployment.sh.
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const target = loadDeploymentTarget(process.argv[2] === '' ? undefined : process.argv[2]);
    process.stdout.write(
      `${target.account}\n${target.region}\n${target.profile}\n${target.ssoSession}\n`,
    );
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
