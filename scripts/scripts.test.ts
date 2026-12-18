import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

/**
 * Runs the real scripts inside a throwaway git repo with fake `aws`, `npm` and `npx` on PATH.
 * The fakes append their argv (and cwd) to a call log, so tests can assert what would have
 * run against AWS and in which order, without credentials or network. The repo gets its own
 * gitignored cdl.local.json (and the resolver that reads it), to show the scripts take every value
 * from it.
 */

const scriptsDir = import.meta.dirname;
const resolver = join(scriptsDir, '..', 'infra', 'lib', 'deployment-target.ts');
const TARGET = {
  account: '111122223333',
  region: 'eu-west-1',
  profile: 'library-sandbox',
  ssoSession: 'library-sso',
};

interface Sandbox {
  readonly repo: string;
  readonly log: string;
  readonly path: string;
  readonly pathWithoutAws: string;
}

function fake(dir: string, name: string, body: string): void {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\necho "${name} $* @ $(pwd)" >> "$CALL_LOG"\n${body}\n`);
  chmodSync(file, 0o755);
}

function git(repo: string, ...args: string[]): void {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
}

function makeSandbox(): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cdl-scripts-')));
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'infra', 'lib'), { recursive: true });
  cpSync(scriptsDir, join(repo, 'scripts'), {
    recursive: true,
    filter: (src) => !src.endsWith('.test.ts'),
  });
  cpSync(resolver, join(repo, 'infra', 'lib', 'deployment-target.ts'));
  writeFileSync(join(repo, '.gitignore'), 'cdl.local.json\n');
  writeFileSync(join(repo, 'cdl.local.json'), JSON.stringify(TARGET));
  git(repo, 'init', '--quiet', '--initial-branch=main');
  git(repo, '-c', 'core.hooksPath=/dev/null', 'add', '.');
  git(
    repo,
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '--quiet',
    '-m',
    'init',
  );

  const bin = join(root, 'bin');
  const binWithoutAws = join(root, 'bin-no-aws');
  mkdirSync(bin);
  mkdirSync(binWithoutAws);
  const awsBody = [
    'if [ -n "$FAKE_AWS_ERROR" ]; then echo "$FAKE_AWS_ERROR" >&2; exit 255; fi',
    // describe-stacks of an Edge stack: its PublicApiBaseUrl, or an error.
    'if [ "$1" = cloudformation ]; then',
    '  if [ -n "$FAKE_CFN_ERROR" ]; then echo "$FAKE_CFN_ERROR" >&2; exit 254; fi',
    '  echo "${FAKE_EDGE_API:-https://d111111abcdef8.cloudfront.net/api/v1}"; exit 0',
    'fi',
    'echo "${FAKE_AWS_ACCOUNT:-111122223333}"',
  ].join('\n');
  const npmBody = 'if [ -n "$FAKE_NPM_FAIL" ]; then exit 1; fi';
  fake(bin, 'aws', awsBody);
  for (const dir of [bin, binWithoutAws]) {
    // The scripts resolve the deployment target with node.
    symlinkSync(process.execPath, join(dir, 'node'));
    fake(dir, 'npm', npmBody);
    fake(
      dir,
      'npx',
      'echo "npx AWS_REGION=$AWS_REGION AWS_DEFAULT_REGION=$AWS_DEFAULT_REGION" >> "$CALL_LOG"',
    );
  }
  const system = '/usr/bin:/bin';
  return {
    repo,
    log: join(root, 'calls.log'),
    path: `${bin}:${system}`,
    pathWithoutAws: `${binWithoutAws}:${system}`,
  };
}

interface Run {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly calls: string[];
}

function run(
  sandbox: Sandbox,
  script: string,
  args: string[] = [],
  env: Record<string, string> = {},
): Run {
  const result = spawnSync(join(sandbox.repo, 'scripts', script), args, {
    cwd: sandbox.repo,
    encoding: 'utf8',
    env: { PATH: sandbox.path, HOME: sandbox.repo, CALL_LOG: sandbox.log, ...env },
  });
  let calls: string[] = [];
  try {
    calls = readFileSync(sandbox.log, 'utf8').trim().split('\n').filter(Boolean);
  } catch {
    // No fake was called.
  }
  // Show paths relative to the sandbox repo.
  calls = calls.map((line) => line.replaceAll(sandbox.repo, '<repo>'));
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls };
}

const GUARD_CALL =
  'aws sts get-caller-identity --profile library-sandbox --region eu-west-1 --query Account --output text @ <repo>';
const edgeCall = (stage: string) =>
  `aws cloudformation describe-stacks --stack-name Cdl-${stage}-Edge --profile library-sandbox ` +
  "--region eu-west-1 --query Stacks[0].Outputs[?OutputKey=='PublicApiBaseUrl'].OutputValue " +
  '--output text @ <repo>';
const DEPLOYED_API = '-c deployedApiBaseUrl=https://d111111abcdef8.cloudfront.net/api/v1';
const NO_EDGE =
  'An error occurred (ValidationError) when calling the DescribeStacks operation: ' +
  'Stack with id Cdl-dev-x-Edge does not exist';

let sandbox: Sandbox;
beforeEach(() => {
  sandbox = makeSandbox();
});

describe('aws-guard.sh', () => {
  it('passes when the deployment profile resolves to the deployment account', () => {
    const result = run(sandbox, 'aws-guard.sh');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("profile 'library-sandbox' is account 111122223333");
    expect(result.calls).toEqual([GUARD_CALL]);
  });

  it('always asks for the deployment profile, whatever AWS_PROFILE says', () => {
    const result = run(sandbox, 'aws-guard.sh', [], { AWS_PROFILE: 'someone-else' });
    expect(result.status).toBe(0);
    expect(result.calls).toEqual([GUARD_CALL]);
  });

  it("checks a stage's own target from the stages of cdl.local.json", () => {
    writeFileSync(
      join(sandbox.repo, 'cdl.local.json'),
      JSON.stringify({ ...TARGET, stages: { demo: { account: '222222222222', profile: 'p2' } } }),
    );
    const demo = run(sandbox, 'aws-guard.sh', ['--stage', 'demo'], {
      FAKE_AWS_ACCOUNT: '222222222222',
    });
    expect(demo.status).toBe(0);
    expect(demo.calls).toEqual([
      'aws sts get-caller-identity --profile p2 --region eu-west-1 --query Account --output text @ <repo>',
    ]);
    const other = run(sandbox, 'aws-guard.sh', ['--stage=dev-x'], {
      FAKE_AWS_ACCOUNT: '222222222222',
    });
    expect(other.status).toBe(1);
    expect(other.stderr).toContain('expected 111122223333');
  });

  it('lets CDL_AWS_* override cdl.local.json, and needs no file when they are set', () => {
    const env = {
      CDL_AWS_ACCOUNT: '222222222222',
      CDL_AWS_REGION: 'ca-central-1',
      CDL_AWS_PROFILE: 'from-env',
      FAKE_AWS_ACCOUNT: '222222222222',
    };
    const call =
      'aws sts get-caller-identity --profile from-env --region ca-central-1 --query Account --output text @ <repo>';
    expect(run(sandbox, 'aws-guard.sh', [], env).calls).toEqual([call]);
    rmSync(join(sandbox.repo, 'cdl.local.json'));
    rmSync(sandbox.log);
    const result = run(sandbox, 'aws-guard.sh', [], env);
    expect(result.status).toBe(0);
    expect(result.calls).toEqual([call]);
  });

  it('rejects unknown arguments', () => {
    const result = run(sandbox, 'aws-guard.sh', ['--bogus']);
    expect(result.status).toBe(2);
    expect(result.calls).toEqual([]);
  });

  it('refuses any other account', () => {
    const result = run(sandbox, 'aws-guard.sh', [], { FAKE_AWS_ACCOUNT: '123456789012' });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/REFUSING: .*'123456789012', expected 111122223333/);
  });

  it('refuses empty or garbled output', () => {
    expect(run(sandbox, 'aws-guard.sh', [], { FAKE_AWS_ACCOUNT: ' ' }).status).toBe(1);
    expect(run(sandbox, 'aws-guard.sh', [], { FAKE_AWS_ACCOUNT: '1111222233330' }).status).toBe(1);
  });

  it('refuses and points at sso login when the session has expired', () => {
    const result = run(sandbox, 'aws-guard.sh', [], {
      FAKE_AWS_ERROR: 'Error when retrieving token from sso: Token has expired and refresh failed',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Token has expired');
    expect(result.stderr).toContain('aws sso login --sso-session library-sso');
  });

  it('points at the profile login when the target names no SSO session', () => {
    writeFileSync(
      join(sandbox.repo, 'cdl.local.json'),
      JSON.stringify({ ...TARGET, ssoSession: undefined }),
    );
    const result = run(sandbox, 'aws-guard.sh', [], { FAKE_AWS_ERROR: 'expired' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('aws sso login --profile library-sandbox');
  });

  it.each([
    [
      'missing',
      undefined,
      /No deployment target\. Copy cdl\.local\.example\.json to cdl\.local\.json/,
    ],
    ['not JSON', '{', /cannot read .*cdl\.local\.json/],
    ['a bad account', JSON.stringify({ ...TARGET, account: '42' }), /invalid or missing "account"/],
  ])('refuses before calling AWS when cdl.local.json is %s', (_, content, message) => {
    const file = join(sandbox.repo, 'cdl.local.json');
    if (content === undefined) rmSync(file);
    else writeFileSync(file, content);
    const result = run(sandbox, 'aws-guard.sh');
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(message);
    expect(result.calls).toEqual([]);
  });

  it('refuses when the AWS CLI is missing', () => {
    const result = run(sandbox, 'aws-guard.sh', [], { PATH: sandbox.pathWithoutAws });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('AWS CLI (aws) is not installed');
  });
});

describe('deploy.sh', () => {
  it('runs guard, reads the Edge API, then verify, then cdk deploy for every stack of the stage', () => {
    const result = run(sandbox, 'deploy.sh', ['--stage', 'dev-x']);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.calls).toEqual([
      GUARD_CALL,
      edgeCall('dev-x'),
      'npm run verify @ <repo>',
      `npx cdk deploy Cdl-dev-x-* --profile library-sandbox -c stage=dev-x ${DEPLOYED_API} @ <repo>/infra`,
      'npx AWS_REGION=eu-west-1 AWS_DEFAULT_REGION=eu-west-1',
    ]);
  });

  it('requires the public site when its stack is selected, and passes the Edge API', () => {
    const result = run(sandbox, 'deploy.sh', ['--stage', 'dev-x', '--stack', 'PublicSite']);
    expect(result.status).toBe(0);
    expect(result.calls[1]).toBe(edgeCall('dev-x'));
    expect(result.calls.at(-2)).toBe(
      'npx cdk deploy Cdl-dev-x-PublicSite --profile library-sandbox -c stage=dev-x ' +
        `-c requirePublicSite=true ${DEPLOYED_API} @ <repo>/infra`,
    );
  });

  it('deploys without the Edge API while the Edge stack does not exist', () => {
    const all = run(sandbox, 'deploy.sh', ['--stage', 'dev-x'], { FAKE_CFN_ERROR: NO_EDGE });
    expect(all.status).toBe(0);
    expect(all.calls.at(-2)).toBe(
      'npx cdk deploy Cdl-dev-x-* --profile library-sandbox -c stage=dev-x @ <repo>/infra',
    );
    const site = run(sandbox, 'deploy.sh', ['--stage', 'dev-x', '--stack', 'PublicSite'], {
      FAKE_CFN_ERROR: NO_EDGE,
    });
    expect(site.status).toBe(0);
    expect(site.calls.at(-2)).toContain('-c stage=dev-x -c requirePublicSite=true @ <repo>/infra');
  });

  it('stops before verify when the Edge outputs cannot be read', () => {
    const result = run(sandbox, 'deploy.sh', ['--stage', 'dev-x'], {
      FAKE_CFN_ERROR: 'An error occurred (AccessDenied)',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'deploy.sh: cannot read the outputs of Cdl-dev-x-Edge: An error occurred (AccessDenied)',
    );
    expect(result.calls).toEqual([GUARD_CALL, edgeCall('dev-x')]);
  });

  it('pins the CLI to the deployment region even when the shell has another AWS_REGION', () => {
    const result = run(sandbox, 'deploy.sh', ['--stage', 'dev-x'], { AWS_REGION: 'us-west-2' });
    expect(result.status).toBe(0);
    expect(result.calls.at(-1)).toBe('npx AWS_REGION=eu-west-1 AWS_DEFAULT_REGION=eu-west-1');
  });

  it('deploys only the selected stacks and passes owner, email and extra cdk args', () => {
    const result = run(
      sandbox,
      'deploy.sh',
      [
        '--stage=dev-x',
        '--stack',
        'Foundation',
        '--stack=Ops',
        '--',
        '--require-approval',
        'never',
      ],
      { CDL_OWNER: 'mz', CDL_ALARM_EMAIL: 'ops@example.edu' },
    );
    expect(result.status).toBe(0);
    expect(result.calls.at(-2)).toBe(
      'npx cdk deploy Cdl-dev-x-Foundation Cdl-dev-x-Ops --profile library-sandbox -c stage=dev-x ' +
        '-c owner=mz -c alarmEmail=ops@example.edu --require-approval never @ <repo>/infra',
    );
    // No public site selected: no lookup.
    expect(result.calls.some((call) => call.includes('describe-stacks'))).toBe(false);
  });

  it.each([
    [[], /missing --stage/],
    [['--stage', 'prod'], /invalid stage 'prod'/],
    [['--stage', 'dev-X'], /invalid stage/],
    [['--stage', 'dev-x', '--stack', 'foundation;rm'], /invalid stack name/],
    [['--bogus'], /unknown argument/],
  ])('rejects %j before touching AWS', (args, message) => {
    const result = run(sandbox, 'deploy.sh', args);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(message);
    expect(result.calls).toEqual([]);
  });

  it('stops before verify and deploy when the guard refuses', () => {
    const result = run(sandbox, 'deploy.sh', ['--stage', 'dev-x'], {
      FAKE_AWS_ACCOUNT: '111111111111',
    });
    expect(result.status).toBe(1);
    expect(result.calls).toEqual([GUARD_CALL]);
  });

  it('explains how to create cdl.local.json when no target is configured', () => {
    rmSync(join(sandbox.repo, 'cdl.local.json'));
    const result = run(sandbox, 'deploy.sh', ['--stage', 'dev-x']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      'deploy.sh: No deployment target. Copy cdl.local.example.json to cdl.local.json',
    );
    expect(result.calls).toEqual([]);
  });

  it('deploys with the profile of the stage from cdl.local.json', () => {
    writeFileSync(
      join(sandbox.repo, 'cdl.local.json'),
      JSON.stringify({ ...TARGET, stages: { 'dev-x': { profile: 'library-dev' } } }),
    );
    const result = run(sandbox, 'deploy.sh', ['--stage', 'dev-x']);
    expect(result.status).toBe(0);
    expect(result.calls[0]).toContain('--profile library-dev');
    expect(result.calls.at(-2)).toContain('npx cdk deploy Cdl-dev-x-* --profile library-dev');
  });

  it('does not deploy when verify fails', () => {
    const result = run(sandbox, 'deploy.sh', ['--stage', 'dev-x'], { FAKE_NPM_FAIL: '1' });
    expect(result.status).not.toBe(0);
    expect(result.calls).toEqual([GUARD_CALL, edgeCall('dev-x'), 'npm run verify @ <repo>']);
  });

  it('deploys test only from a clean HEAD', () => {
    writeFileSync(join(sandbox.repo, 'dirty.txt'), 'x');
    const dirty = run(sandbox, 'deploy.sh', ['--stage', 'test']);
    expect(dirty.status).toBe(2);
    expect(dirty.stderr).toContain('clean HEAD');
    expect(dirty.calls).toEqual([]);

    git(sandbox.repo, 'clean', '-fdq');
    const clean = run(sandbox, 'deploy.sh', ['--stage', 'test']);
    expect(clean.status).toBe(0);
    expect(clean.calls.at(-2)).toContain(
      'npx cdk deploy Cdl-test-* --profile library-sandbox -c stage=test',
    );
  });

  it('deploys demo only from a HEAD tagged demo-YYYYMMDD', () => {
    const untagged = run(sandbox, 'deploy.sh', ['--stage', 'demo']);
    expect(untagged.status).toBe(2);
    expect(untagged.stderr).toContain('demo-YYYYMMDD');
    expect(untagged.calls).toEqual([]);

    git(sandbox.repo, 'tag', 'demo-20261023');
    const tagged = run(sandbox, 'deploy.sh', ['--stage', 'demo']);
    expect(tagged.status).toBe(0);
    expect(tagged.calls.at(-2)).toContain('-c stage=demo');
  });

  it('accepts demo-YYYYMMDD-N for a second demo deploy on one day, nothing else', () => {
    git(sandbox.repo, 'tag', 'demo-20261023-x');
    expect(run(sandbox, 'deploy.sh', ['--stage', 'demo']).status).toBe(2);

    git(sandbox.repo, 'tag', 'demo-20261023-2');
    expect(run(sandbox, 'deploy.sh', ['--stage', 'demo']).status).toBe(0);
  });

  it('deploys share only from a HEAD tagged share-YYYYMMDD, not a demo tag', () => {
    git(sandbox.repo, 'tag', 'demo-20261023');
    const demoTag = run(sandbox, 'deploy.sh', ['--stage', 'share']);
    expect(demoTag.status).toBe(2);
    expect(demoTag.stderr).toContain('share-YYYYMMDD');
    expect(demoTag.calls).toEqual([]);

    git(sandbox.repo, 'tag', 'share-20261023-2');
    const tagged = run(sandbox, 'deploy.sh', ['--stage', 'share']);
    expect(tagged.status).toBe(0);
    expect(tagged.calls.at(-2)).toContain('npx cdk deploy Cdl-share-* --profile library-sandbox');
  });
});

describe('destroy.sh', () => {
  it('runs the guard, then cdk destroy for the stage', () => {
    const result = run(sandbox, 'destroy.sh', ['--stage', 'dev-x', '--', '--force']);
    expect(result.status).toBe(0);
    expect(result.calls).toEqual([
      GUARD_CALL,
      edgeCall('dev-x'),
      `npx cdk destroy Cdl-dev-x-* --profile library-sandbox -c stage=dev-x ${DEPLOYED_API} ` +
        '--force @ <repo>/infra',
      'npx AWS_REGION=eu-west-1 AWS_DEFAULT_REGION=eu-west-1',
    ]);
  });

  it.each(['demo', 'share'])('refuses %s', (stage) => {
    const result = run(sandbox, 'destroy.sh', ['--stage', stage]);
    expect(result.status).toBe(2);
    expect(result.calls).toEqual([]);
  });

  it('does not destroy when the guard refuses', () => {
    const result = run(sandbox, 'destroy.sh', ['--stage', 'dev-x'], { FAKE_AWS_ERROR: 'expired' });
    expect(result.status).toBe(1);
    expect(result.calls).toEqual([GUARD_CALL]);
  });
});

describe('test-integration.sh', () => {
  it('runs the guard, then the integration vitest project, passing extra args', () => {
    const result = run(sandbox, 'test-integration.sh', ['--stage', 'dev-x', '--', '-t', 'IIIF']);
    expect(result.status).toBe(0);
    expect(result.calls).toEqual([
      GUARD_CALL,
      'npx vitest run --config tests/integration/vitest.config.ts -t IIIF @ <repo>',
      'npx AWS_REGION=eu-west-1 AWS_DEFAULT_REGION=eu-west-1',
    ]);
  });

  it.each([
    [[], /missing --stage/],
    [['--stage', 'prod'], /invalid stage/],
    [['--stage', 'dev-x', '--stack', 'Edge'], /--stack does not apply/],
  ])('rejects %j before touching AWS', (args, message) => {
    const result = run(sandbox, 'test-integration.sh', args);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(message);
    expect(result.calls).toEqual([]);
  });

  it('does not run the tests when the guard refuses', () => {
    const result = run(sandbox, 'test-integration.sh', ['--stage', 'test'], {
      FAKE_AWS_ERROR: 'expired',
    });
    expect(result.status).toBe(1);
    expect(result.calls).toEqual([GUARD_CALL]);
  });
});

describe('test-e2e.sh', () => {
  it('runs the guard, then Playwright with the e2e config, passing extra args', () => {
    const result = run(sandbox, 'test-e2e.sh', ['--stage', 'dev-x', '--', '--headed']);
    expect(result.status).toBe(0);
    expect(result.calls).toEqual([
      GUARD_CALL,
      'npx playwright test --config tests/e2e/playwright.config.ts --headed @ <repo>',
      'npx AWS_REGION=eu-west-1 AWS_DEFAULT_REGION=eu-west-1',
    ]);
  });

  it.each([
    [[], /missing --stage/],
    [['--stage', 'demo'], /demo does not allow/],
    [['--stage', 'share'], /share does not allow/],
    [['--stage', 'dev-x', '--stack', 'Edge'], /--stack does not apply/],
  ])('rejects %j before touching AWS', (args, message) => {
    const result = run(sandbox, 'test-e2e.sh', args);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(message);
    expect(result.calls).toEqual([]);
  });

  it('does not run the tests when the guard refuses', () => {
    const result = run(sandbox, 'test-e2e.sh', ['--stage', 'test'], { FAKE_AWS_ERROR: 'expired' });
    expect(result.status).toBe(1);
    expect(result.calls).toEqual([GUARD_CALL]);
  });
});

describe('check-private.mjs', () => {
  // Built at run time, so this file does not trip the check itself.
  const account = ['9876', '5432', '1098'].join('');
  const role = ['AWSReservedSSO', 'Admin', '0123456789abcdef'].join('_');

  function check(files: Record<string, string>, env: Record<string, string> = {}) {
    for (const [file, content] of Object.entries(files)) {
      writeFileSync(join(sandbox.repo, file), content);
    }
    return spawnSync(process.execPath, [join(sandbox.repo, 'scripts', 'check-private.mjs')], {
      cwd: sandbox.repo,
      encoding: 'utf8',
      env: { PATH: sandbox.path, HOME: sandbox.repo, ...env },
    });
  }

  it('passes placeholders, repeated digits and UUIDs', () => {
    const result = check({
      'ok.md': [
        'arn:aws:s3:::cdl-dev-x-ingest-123456789012 111122223333 000000000000',
        '01890000-0000-7000-8000-000000000000 1791745340580 <ACCOUNT_ID>',
      ].join('\n'),
    });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it('flags any other account id and SSO role names, in new files too', () => {
    const result = check({ 'a.md': `x\nbucket-${account}\n`, 'b.json': `"${role}"` });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`a.md:2: AWS account id ${account}`);
    expect(result.stderr).toContain(`b.json:1: SSO role ${role}`);
  });

  it('flags the values of the local deployment target, but not cdl.local.json itself', () => {
    const result = check({
      'c.md': 'aws sso login --sso-session library-sso\nlibrary-sandboxes\n',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('c.md:1: a value from the local deployment target');
    expect(result.stderr).not.toContain('c.md:2');
    expect(result.stderr).not.toMatch(/^cdl\.local\.json:/m);
  });

  it('flags CloudFront domains, user pool ids and home directories, but not their examples', () => {
    const domain = ['d', 'abcdefgh1234', '.cloudfront.net'].join('');
    const pool = ['us-east-1', 'AbCdEf123'].join('_');
    const home = ['', 'Users', 'alice', 'x'].join('/');
    const result = check({
      'e.md': `https://${domain}/api/v1\n${pool}\n${home}\n`,
      'ok.md': 'd111111abcdef8.cloudfront.net d111.cloudfront.net us-east-1_TEST /Users/someone/x',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`e.md:1: CloudFront domain ${domain}`);
    expect(result.stderr).toContain(`e.md:2: Cognito user pool id ${pool}`);
    expect(result.stderr).toContain(`e.md:3: home directory ${home.slice(0, -1)}`);
    expect(result.stderr).not.toContain('ok.md');
  });

  it('flags the public-site hosts and the "private" strings of cdl.local.json', () => {
    writeFileSync(
      join(sandbox.repo, 'cdl.local.json'),
      JSON.stringify({
        ...TARGET,
        stages: { demo: { publicSite: { apiBaseUrl: 'https://library.example.edu/api/v1' } } },
        private: ['Secret Project'],
      }),
    );
    const result = check({ 'f.md': 'library.example.edu\nthe secret project\n' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('f.md:1: a value from the local deployment target');
    expect(result.stderr).toContain('f.md:2: a value from the local deployment target');
  });

  it('flags CDL_AWS_* values too', () => {
    const result = check({ 'd.md': 'profile from-env\n' }, { CDL_AWS_PROFILE: 'from-env' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('d.md:1: a value from the local deployment target');
  });

  it('ignores placeholders left in cdl.local.json', () => {
    writeFileSync(
      join(sandbox.repo, 'cdl.local.json'),
      JSON.stringify({ ...TARGET, profile: '<AWS_PROFILE>', private: ['<PRIVATE_STRING>'] }),
    );
    const result = check({ 'g.md': 'aws sso login --profile <AWS_PROFILE>\n<PRIVATE_STRING>\n' });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it('flags private terms as whole words in any case, but not in .gitignore', () => {
    // Built at run time, so this file does not name the term.
    const term = ['Top', 'Tal'].join('');
    const result = check({
      'h.md': `handed to ${term.toUpperCase()} later\n`,
      'ok.md': `${term}s and x${term} are other words\n`,
      '.gitignore': `cdl.local.json\n.${term.toLowerCase()}/\n`,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`h.md:1: private term ${term.toUpperCase()}`);
    expect(result.stderr).not.toContain('ok.md');
    expect(result.stderr).not.toContain('.gitignore');
  });

  function commit(message: string): string {
    git(
      sandbox.repo,
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      message,
    );
    return spawnSync('git', ['rev-parse', 'HEAD'], { cwd: sandbox.repo, encoding: 'utf8' })
      .stdout.trim()
      .slice(0, 12);
  }

  function checkRange(args: string[]) {
    return spawnSync(
      process.execPath,
      [join(sandbox.repo, 'scripts', 'check-private.mjs'), ...args],
      { cwd: sandbox.repo, encoding: 'utf8', env: { PATH: sandbox.path, HOME: sandbox.repo } },
    );
  }

  it('checks the commit messages of a range with --range', () => {
    const clean = commit('Placeholders only: 123456789012');
    const leaky = commit(`Deploy notes\n\nRan against ${account}`);
    const result = checkRange(['--range', `${clean}~1..HEAD`]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`commit ${leaky} message line 3: AWS account id ${account}`);
    expect(result.stderr).not.toContain(`commit ${clean}`);
    const before = checkRange(['--range', `${clean}~1..${clean}`]);
    expect(before.stderr).toBe('');
    expect(before.stdout).toContain('1 commit message in');
  });

  it('checks nothing more with --pushed when there is no upstream, and refuses other arguments', () => {
    commit(`Ran against ${account}`);
    const pushed = checkRange(['--pushed']);
    expect(pushed.status).toBe(0);
    expect(pushed.stdout).toContain('no commit messages checked');
    expect(checkRange(['--range']).status).toBe(2);
    expect(checkRange(['--everything']).status).toBe(2);
  });
});

describe('shell syntax', () => {
  it.each([
    'aws-guard.sh',
    'deploy.sh',
    'destroy.sh',
    'test-integration.sh',
    'test-e2e.sh',
    'iiif-validator.sh',
    'presentation-validator.sh',
    'lib/stage-args.sh',
    'lib/deployment.sh',
  ])('%s parses', (file) => {
    expect(spawnSync('bash', ['-n', join(scriptsDir, file)]).status).toBe(0);
  });
});
