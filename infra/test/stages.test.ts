import { RemovalPolicy } from 'aws-cdk-lib';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isValidStageName,
  resolveStage,
  resourceName,
  stackName,
  stageTags,
} from '../lib/stages.js';

describe('stage names', () => {
  it.each(['dev-x', 'dev-mz', 'dev-a1', 'dev-abcdefghijkl', 'test', 'demo', 'share'])(
    'accepts %s',
    (name) => {
      expect(isValidStageName(name)).toBe(true);
    },
  );

  it.each([
    'dev',
    'dev-',
    'dev-MZ',
    'dev-1a',
    'dev-a_b',
    'dev-abcdefghijklm',
    'prod',
    'production',
    'Test',
    'test-1',
    'Share',
    'share-1',
    ' dev-x',
  ])('rejects %j', (name) => {
    expect(isValidStageName(name)).toBe(false);
    expect(() => resolveStage(name)).toThrow(/Invalid stage/);
  });

  it('requires a stage', () => {
    expect(() => resolveStage(undefined)).toThrow(/No stage selected/);
    expect(() => resolveStage('')).toThrow(/No stage selected/);
  });
});

describe('resolveStage', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('pins every stage to the deployment account and region', () => {
    // vitest.config.ts sets the placeholder target through CDL_AWS_*.
    for (const name of ['dev-x', 'test', 'demo', 'share']) {
      expect(resolveStage(name).env).toEqual({ account: '123456789012', region: 'us-east-1' });
    }
  });

  it("takes each stage's account and region from the local config", () => {
    const file = join(mkdtempSync(join(tmpdir(), 'cdl-stage-')), 'cdl.local.json');
    writeFileSync(
      file,
      JSON.stringify({
        account: '111122223333',
        region: 'eu-west-1',
        profile: 'library',
        stages: { demo: { account: '222222222222', region: 'eu-central-1' } },
      }),
    );
    vi.stubEnv('CDL_LOCAL_CONFIG', file);
    vi.stubEnv('CDL_AWS_ACCOUNT', '');
    vi.stubEnv('CDL_AWS_REGION', '');
    expect(resolveStage('dev-x').env).toEqual({ account: '111122223333', region: 'eu-west-1' });
    expect(resolveStage('demo').env).toEqual({ account: '222222222222', region: 'eu-central-1' });
  });

  it('synthesizes for the placeholder account when no target is configured', () => {
    vi.stubEnv('CDL_LOCAL_CONFIG', join(tmpdir(), 'cdl-no-such-dir', 'cdl.local.json'));
    vi.stubEnv('CDL_AWS_ACCOUNT', '');
    expect(resolveStage('test').env).toEqual({ account: '123456789012', region: 'us-east-1' });
  });

  it('derives prefix and default owner', () => {
    const dev = resolveStage('dev-mz');
    expect(dev).toMatchObject({ kind: 'dev', prefix: 'cdl-dev-mz', owner: 'mz' });
    expect(resolveStage('test')).toMatchObject({
      kind: 'test',
      prefix: 'cdl-test',
      owner: 'cdl-team',
    });
    expect(resolveStage('dev-mz', { owner: 'jdoe@example.edu' }).owner).toBe('jdoe@example.edu');
  });

  it('rejects owners that are not valid tag values and malformed emails', () => {
    expect(() => resolveStage('dev-x', { owner: 'bad\nowner' })).toThrow(/Invalid owner/);
    expect(() => resolveStage('dev-x', { alarmEmail: 'nope' })).toThrow(/Invalid alarmEmail/);
    expect(resolveStage('dev-x', { alarmEmail: 'a@b.edu' }).alarmEmail).toBe('a@b.edu');
    expect(resolveStage('dev-x')).not.toHaveProperty('alarmEmail');
  });

  it('applies the §6.9 settings per stage kind', () => {
    const dev = resolveStage('dev-x');
    const test = resolveStage('test');
    const demo = resolveStage('demo');

    expect(dev).toMatchObject({
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      logRetention: RetentionDays.TWO_WEEKS,
      stepFunctionsLogLevel: 'ALL',
      aurora: { minAcu: 0, maxAcu: 2, autoPauseSeconds: 600, backupRetentionDays: 1 },
      contentEmbedderConcurrency: 2,
      adminApiThrottle: { rateLimit: 20, burstLimit: 40 },
      alarmsEnabled: false,
      terminationProtection: false,
    });
    expect(test).toMatchObject({
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: false,
      logRetention: RetentionDays.TWO_WEEKS,
      stepFunctionsLogLevel: 'ALL',
      aurora: { minAcu: 0, maxAcu: 2, autoPauseSeconds: 600, backupRetentionDays: 1 },
      contentEmbedderConcurrency: 2,
      adminApiThrottle: { rateLimit: 20, burstLimit: 40 },
      alarmsEnabled: true,
      terminationProtection: false,
    });
    expect(demo).toMatchObject({
      removalPolicy: RemovalPolicy.RETAIN,
      autoDeleteObjects: false,
      logRetention: RetentionDays.ONE_MONTH,
      stepFunctionsLogLevel: 'ERROR',
      aurora: { minAcu: 0, maxAcu: 16, autoPauseSeconds: 3600, backupRetentionDays: 7 },
      contentEmbedderConcurrency: 14,
      adminApiThrottle: { rateLimit: 60, burstLimit: 120 },
      alarmsEnabled: true,
      terminationProtection: true,
    });
  });

  it('gives share the settings of demo under its own names, without the load-test settings', () => {
    const share = resolveStage('share');
    expect(share).toMatchObject({ name: 'share', kind: 'demo', prefix: 'cdl-share' });
    // Nova's quota is per account, which share shares with demo (ADR 0040).
    expect(share.contentEmbedderConcurrency).toBe(2);
    expect(share.aurora).toMatchObject({ minAcu: 0, maxAcu: 4 });
    expect(share.adminApiThrottle).toEqual({ rateLimit: 20, burstLimit: 40 });
    expect({
      ...share,
      name: 'demo',
      prefix: 'cdl-demo',
      contentEmbedderConcurrency: 14,
      aurora: { ...share.aurora, maxAcu: 16 },
      adminApiThrottle: { rateLimit: 60, burstLimit: 120 },
    }).toEqual(resolveStage('demo'));
    expect(stackName(share, 'Edge')).toBe('Cdl-share-Edge');
  });

  it('sets the $100/month budget with 50/80/100% actual and 100% forecast alerts', () => {
    expect(resolveStage('dev-x').budget).toEqual({
      monthlyLimitUsd: 100,
      actualThresholdsPercent: [50, 80, 100],
      forecastThresholdPercent: 100,
    });
  });
});

describe('naming helpers', () => {
  it('builds resource, stack and tag names', () => {
    const stage = resolveStage('dev-mz');
    expect(resourceName(stage, 'alarms')).toBe('cdl-dev-mz-alarms');
    expect(stackName(stage, 'Foundation')).toBe('Cdl-dev-mz-Foundation');
    expect(stageTags(stage)).toEqual({ Project: 'cdl', Stage: 'dev-mz', Owner: 'mz' });
  });
});
