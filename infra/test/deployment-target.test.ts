import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DeploymentTargetError,
  findDeploymentTarget,
  loadDeploymentTarget,
  localPublicSite,
  MISSING_TARGET_MESSAGE,
} from '../lib/deployment-target.js';

const TARGET = {
  account: '111122223333',
  region: 'eu-west-1',
  profile: 'library-sandbox',
  ssoSession: 'library-sso',
};

function localConfig(content: unknown): string {
  const file = join(mkdtempSync(join(tmpdir(), 'cdl-target-')), 'cdl.local.json');
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

const NO_FILE = join(tmpdir(), 'cdl-no-such-dir', 'cdl.local.json');

describe('findDeploymentTarget', () => {
  it('reads the local config', () => {
    expect(findDeploymentTarget(undefined, { file: localConfig(TARGET), env: {} })).toEqual(TARGET);
  });

  it('defaults the SSO session to none', () => {
    const file = localConfig({ ...TARGET, ssoSession: undefined });
    expect(findDeploymentTarget('dev-x', { file, env: {} })).toEqual({ ...TARGET, ssoSession: '' });
  });

  it('lets a stage override any value', () => {
    const file = localConfig({
      ...TARGET,
      stages: { demo: { account: '222222222222', profile: 'library-demo', ssoSession: '' } },
    });
    expect(findDeploymentTarget('demo', { file, env: {} })).toEqual({
      ...TARGET,
      account: '222222222222',
      profile: 'library-demo',
      ssoSession: '',
    });
    expect(findDeploymentTarget('test', { file, env: {} })).toEqual(TARGET);
    expect(findDeploymentTarget(undefined, { file, env: {} })).toEqual(TARGET);
  });

  it('lets CDL_AWS_* variables override the file, stage values included', () => {
    const file = localConfig({ ...TARGET, stages: { demo: { account: '222222222222' } } });
    const env = {
      CDL_AWS_ACCOUNT: '333333333333',
      CDL_AWS_REGION: 'ca-central-1',
      CDL_AWS_PROFILE: 'other',
      CDL_SSO_SESSION: 'other-sso',
    };
    expect(findDeploymentTarget('demo', { file, env })).toEqual({
      account: '333333333333',
      region: 'ca-central-1',
      profile: 'other',
      ssoSession: 'other-sso',
    });
  });

  it('treats empty variables as unset', () => {
    const env = { CDL_AWS_ACCOUNT: '', CDL_AWS_PROFILE: '' };
    expect(findDeploymentTarget(undefined, { file: localConfig(TARGET), env })).toEqual(TARGET);
  });

  it('uses AWS_PROFILE only when nothing else names a profile', () => {
    const env = { AWS_PROFILE: 'shell-profile' };
    expect(findDeploymentTarget(undefined, { file: localConfig(TARGET), env })?.profile).toBe(
      'library-sandbox',
    );
    const file = localConfig({ ...TARGET, profile: undefined });
    expect(findDeploymentTarget(undefined, { file, env })?.profile).toBe('shell-profile');
  });

  it('works from the environment alone', () => {
    const env = {
      CDL_AWS_ACCOUNT: TARGET.account,
      CDL_AWS_REGION: TARGET.region,
      AWS_PROFILE: TARGET.profile,
    };
    expect(findDeploymentTarget('dev-x', { file: NO_FILE, env })).toEqual({
      ...TARGET,
      ssoSession: '',
    });
  });

  it('reads CDL_LOCAL_CONFIG', () => {
    const env = { CDL_LOCAL_CONFIG: localConfig(TARGET) };
    expect(findDeploymentTarget(undefined, { env })).toEqual(TARGET);
  });

  it('is undefined with no file and no CDL_AWS_ACCOUNT', () => {
    expect(findDeploymentTarget('dev-x', { file: NO_FILE, env: {} })).toBeUndefined();
    expect(() => loadDeploymentTarget('dev-x', { file: NO_FILE, env: {} })).toThrow(
      MISSING_TARGET_MESSAGE,
    );
  });

  it.each([
    [{ region: 'us-east-1', profile: 'p' }, 'account'],
    [{ account: '12345', region: 'us-east-1', profile: 'p' }, 'account'],
    [{ account: '<ACCOUNT_ID>', region: 'us-east-1', profile: 'p' }, 'account'],
    [{ account: '111122223333', region: 'mars', profile: 'p' }, 'region'],
    [{ account: '111122223333', profile: 'p' }, 'region'],
    [{ account: '111122223333', region: 'us-east-1', profile: 'a b' }, 'profile'],
    [{ account: '111122223333', region: 'us-east-1' }, 'profile'],
    [{ account: '111122223333', region: 'us-east-1', profile: 'p', ssoSession: 7 }, 'ssoSession'],
  ])('rejects %j', (target, key) => {
    const file = localConfig(target);
    expect(() => findDeploymentTarget(undefined, { file, env: {} })).toThrow(
      `${file}: invalid or missing "${key}"`,
    );
  });

  it('rejects a file that is not a JSON object or has malformed stages', () => {
    for (const content of ['{', '[]', JSON.stringify({ ...TARGET, stages: [] })]) {
      expect(() =>
        findDeploymentTarget(undefined, { file: localConfig(content), env: {} }),
      ).toThrow(DeploymentTargetError);
    }
    const file = localConfig({ ...TARGET, stages: { demo: 'x' } });
    expect(() => findDeploymentTarget('demo', { file, env: {} })).toThrow('"stages.demo"');
  });

  it('rejects an invalid environment value', () => {
    const env = { CDL_AWS_ACCOUNT: '42', CDL_AWS_REGION: 'us-east-1', CDL_AWS_PROFILE: 'p' };
    expect(() => findDeploymentTarget(undefined, { file: NO_FILE, env })).toThrow(
      'the environment: invalid or missing "account" (set it there or in CDL_AWS_ACCOUNT)',
    );
  });
});

describe('localPublicSite', () => {
  it("reads a stage's publicSite entry, empty when there is none", () => {
    const publicSite = { apiBaseUrl: 'https://d111111abcdef8.cloudfront.net/api/v1' };
    const file = localConfig({ ...TARGET, stages: { demo: { publicSite } } });
    expect(localPublicSite('demo', { file, env: {} })).toEqual({
      values: publicSite,
      where: `${file}: stages.demo.publicSite`,
    });
    expect(localPublicSite('test', { file, env: {} }).values).toEqual({});
    expect(localPublicSite('demo', { file: NO_FILE, env: {} }).values).toEqual({});
  });

  it('rejects a publicSite that is not an object', () => {
    const file = localConfig({ ...TARGET, stages: { demo: { publicSite: 'x' } } });
    expect(() => localPublicSite('demo', { file, env: {} })).toThrow('must be an object');
  });
});
