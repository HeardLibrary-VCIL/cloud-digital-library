import { Match } from 'aws-cdk-lib/assertions';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sharpForLambdaArm64 } from '../lib/constructs/iiif-image-service.js';
import { resourcesOf, synthStage, type CfnResourceJson } from './helpers.js';

const ACCOUNT = '123456789012';
const { templates } = synthStage('dev-x');
const edge = templates.edge;

function find(
  predicate: (resource: CfnResourceJson) => boolean,
  what: string,
): [string, CfnResourceJson] {
  const found = resourcesOf(edge).find(([, r]) => predicate(r));
  if (found === undefined) throw new Error(`not found: ${what}`);
  return found;
}

function only(type: string): [string, CfnResourceJson] {
  const found = resourcesOf(edge).filter(([, r]) => r.Type === type);
  expect(found, type).toHaveLength(1);
  return find((r) => r.Type === type, type);
}

const [functionId, iiifFunction] = find(
  (r) =>
    r.Type === 'AWS::Lambda::Function' && r.Properties?.['FunctionName'] === 'cdl-dev-x-iiif-image',
  'IIIF function',
);
const [, distribution] = only('AWS::CloudFront::Distribution');
const distributionConfig = distribution.Properties?.['DistributionConfig'] as {
  DefaultCacheBehavior: Record<string, unknown>;
  CacheBehaviors: Record<string, unknown>[];
  Origins: { Id: string; OriginAccessControlId?: unknown; S3OriginConfig?: unknown }[];
  [key: string]: unknown;
};

describe('IIIF image function', () => {
  it('runs Node.js 24 on arm64 with 3008 MB, 10 s, X-Ray and JSON logs', () => {
    expect(iiifFunction.Properties).toMatchObject({
      Runtime: 'nodejs24.x',
      Architectures: ['arm64'],
      MemorySize: 3008,
      Timeout: 10,
      TracingConfig: { Mode: 'Active' },
      LoggingConfig: { LogFormat: 'JSON', LogGroup: { Ref: expect.any(String) as unknown } },
      Environment: {
        Variables: {
          NODE_OPTIONS: '--enable-source-maps',
          POWERTOOLS_SERVICE_NAME: 'iiif-image',
          sourceBucket: {
            'Fn::GetStackOutput': expect.objectContaining({
              StackName: 'Cdl-dev-x-Data',
            }) as unknown,
          },
        },
      },
    });
    edge.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: '/cdl-dev-x/lambda/iiif-image',
      RetentionInDays: 14,
    });
  });

  it('has a Function URL with AWS_IAM auth and response streaming, and no public invoke', () => {
    const [, url] = only('AWS::Lambda::Url');
    expect(url.Properties).toEqual({
      AuthType: 'AWS_IAM',
      InvokeMode: 'RESPONSE_STREAM',
      TargetFunctionArn: { 'Fn::GetAtt': [functionId, 'Arn'] },
    });
    const permissions = resourcesOf(edge).filter(([, r]) => r.Type === 'AWS::Lambda::Permission');
    expect(permissions.length).toBeGreaterThan(0);
    for (const [, permission] of permissions) {
      expect(permission.Properties?.['Principal']).toBe('cloudfront.amazonaws.com');
      expect(JSON.stringify(permission.Properties?.['SourceArn'])).toContain(':distribution/');
    }
  });

  it('may be invoked only by this distribution, through the Function URL', () => {
    const actions = resourcesOf(edge)
      .filter(([, r]) => r.Type === 'AWS::Lambda::Permission')
      .map(([, r]) => ({
        action: r.Properties?.['Action'],
        viaUrl: r.Properties?.['InvokedViaFunctionUrl'],
      }));
    expect(actions).toEqual(
      expect.arrayContaining([
        { action: 'lambda:InvokeFunctionUrl', viaUrl: undefined },
        { action: 'lambda:InvokeFunction', viaUrl: true },
      ]),
    );
    expect(actions).toHaveLength(2);
  });

  it('may read pyramids and write its own log group, nothing else', () => {
    const roleId = (iiifFunction.Properties?.['Role'] as { 'Fn::GetAtt': [string, string] })[
      'Fn::GetAtt'
    ][0];
    const role = resourcesOf(edge).find(([id]) => id === roleId)?.[1];
    expect(role?.Properties?.['Description']).toBe('Execution role of cdl-dev-x-iiif-image');
    expect(role?.Properties).not.toHaveProperty('ManagedPolicyArns');
    expect(role?.Properties?.['Policies']).toEqual([
      {
        PolicyName: 'WriteOwnLogGroup',
        PolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
              Resource: { 'Fn::GetAtt': [expect.any(String) as unknown, 'Arn'] },
            },
          ],
        },
      },
    ]);
    edge.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: [
          {
            Effect: 'Allow',
            Action: ['xray:PutTelemetryRecords', 'xray:PutTraceSegments'],
            Resource: '*',
          },
          {
            Sid: 'ReadPyramids',
            Effect: 'Allow',
            Action: 's3:GetObject',
            Resource: `arn:aws:s3:::cdl-dev-x-derivatives-${ACCOUNT}/pyramids/*`,
          },
        ],
      },
    });
    const json = JSON.stringify(edge.toJSON());
    expect(json).not.toContain('logs:CreateLogGroup');
    expect(json).not.toContain('s3:ListBucket');
  });

  it('has an error alarm that notifies the alarm topic only where alarms are enabled', () => {
    const alarm = {
      AlarmName: 'cdl-dev-x-iiif-image-errors',
      MetricName: 'Errors',
      Namespace: 'AWS/Lambda',
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
      AlarmActions: [
        { 'Fn::GetStackOutput': Match.objectLike({ StackName: 'Cdl-dev-x-Foundation' }) },
      ],
    };
    edge.hasResourceProperties('AWS::CloudWatch::Alarm', { ...alarm, ActionsEnabled: false });
    synthStage('test').templates.edge.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'cdl-test-iiif-image-errors',
      ActionsEnabled: true,
    });
  });

  it('installs the linux-arm64 sharp build pinned to the lock file version', () => {
    const lock = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', '..', 'package-lock.json'), 'utf8'),
    ) as { packages: Record<string, { version: string }> };
    const version = lock.packages['node_modules/sharp']?.version;
    const commands = sharpForLambdaArm64().afterBundling('/in', '/out');
    // CDK runs each hook command in a separate shell, so state must not span commands.
    expect(commands).toHaveLength(1);
    const [command] = commands;
    expect(command).toMatch(/^set -euo pipefail; tmp="\$\(mktemp -d\)"; .*cd "\$tmp";/);
    expect(command).toMatch(/npm install .*--os=linux --cpu=arm64 --libc=glibc/);
    expect(command).toContain(`sharp@${String(version)}`);
    expect(command).toContain('--ignore-scripts');
    expect(command).toMatch(/mv node_modules "\/out\/node_modules"$/);
  });

  it('really installs into the bundle directory and leaves the working directory alone', () => {
    const root = mkdtempSync(join(tmpdir(), 'cdl-hook-'));
    const out = join(root, 'out');
    const bin = join(root, 'bin');
    mkdirSync(out);
    mkdirSync(bin);
    // A fake npm that "installs" by creating node_modules/sharp in its working directory.
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\nmkdir -p node_modules/sharp\n');
    chmodSync(join(bin, 'npm'), 0o755);
    const [command] = sharpForLambdaArm64('0.0.0').afterBundling('/in', out);
    execFileSync('bash', ['-c', String(command)], {
      cwd: root,
      env: { ...process.env, PATH: `${bin}:${process.env['PATH'] ?? ''}` },
    });
    expect(readdirSync(join(out, 'node_modules'))).toEqual(['sharp']);
    expect(readdirSync(root).sort()).toEqual(['bin', 'out']);
  });
});

describe('CloudFront distribution', () => {
  it('serves /iiif/2/* and /iiif/3/* from the Function URL through origin access control', () => {
    const behaviors = distributionConfig.CacheBehaviors.filter((b) =>
      String(b['PathPattern']).startsWith('/iiif/'),
    );
    expect(behaviors.map((b) => b['PathPattern'])).toEqual(['/iiif/2/*', '/iiif/3/*']);
    const originIds = new Set(behaviors.map((b) => b['TargetOriginId']));
    expect(originIds.size).toBe(1);
    const origin = distributionConfig.Origins.find((o) => originIds.has(o.Id));
    expect(origin?.OriginAccessControlId).toEqual({
      'Fn::GetAtt': [expect.stringMatching(/^IiifImageOac/) as unknown, 'Id'],
    });
    for (const behavior of behaviors) {
      expect(behavior).toMatchObject({
        ViewerProtocolPolicy: 'redirect-to-https',
        AllowedMethods: ['GET', 'HEAD', 'OPTIONS'],
        Compress: true,
        CachePolicyId: { Ref: expect.stringMatching(/^IiifImageCachePolicy/) as unknown },
        ResponseHeadersPolicyId: { Ref: expect.stringMatching(/^SecurityHeaders/) as unknown },
        FunctionAssociations: [
          {
            EventType: 'viewer-request',
            FunctionARN: {
              'Fn::GetAtt': [
                expect.stringMatching(/^ForwardHostFunction/) as unknown,
                'FunctionARN',
              ],
            },
          },
        ],
      });
      expect(behavior).not.toHaveProperty('OriginRequestPolicyId');
    }
  });

  it('signs every origin request: SigV4 OAC for Lambda and for S3, no legacy OAI', () => {
    edge.resourceCountIs('AWS::CloudFront::OriginAccessControl', 3);
    edge.hasResourceProperties('AWS::CloudFront::OriginAccessControl', {
      OriginAccessControlConfig: {
        Name: 'cdl-dev-x-iiif-image',
        OriginAccessControlOriginType: 'lambda',
        SigningBehavior: 'always',
        SigningProtocol: 'sigv4',
      },
    });
    edge.hasResourceProperties('AWS::CloudFront::OriginAccessControl', {
      OriginAccessControlConfig: {
        Name: 'cdl-dev-x-ui',
        OriginAccessControlOriginType: 's3',
        SigningBehavior: 'always',
        SigningProtocol: 'sigv4',
      },
    });
    edge.hasResourceProperties('AWS::CloudFront::OriginAccessControl', {
      OriginAccessControlConfig: {
        Name: 'cdl-dev-x-media',
        OriginAccessControlOriginType: 's3',
        SigningBehavior: 'always',
        SigningProtocol: 'sigv4',
      },
    });
    edge.resourceCountIs('AWS::CloudFront::CloudFrontOriginAccessIdentity', 0);
    // The Public API (anonymous, S6) and Admin API (Cognito JWT, S8) origins are API Gateway;
    // every other origin is signed.
    const signed = distributionConfig.Origins.filter(
      (o) => !JSON.stringify(o).includes('execute-api'),
    );
    expect(signed).toHaveLength(distributionConfig.Origins.length - 2);
    for (const origin of signed) {
      expect(origin.OriginAccessControlId, origin.Id).toBeDefined();
    }
  });

  it('serves everything else from the UI bucket, readable only by this distribution', () => {
    expect(distributionConfig.DefaultCacheBehavior).toMatchObject({
      ViewerProtocolPolicy: 'redirect-to-https',
      Compress: true,
    });
    expect(distributionConfig['DefaultRootObject']).toBe('index.html');
    const [uiId] = find(
      (r) =>
        r.Type === 'AWS::S3::Bucket' && r.Properties?.['BucketName'] === `cdl-dev-x-ui-${ACCOUNT}`,
      'UI bucket',
    );
    edge.hasResourceProperties('AWS::S3::BucketPolicy', {
      Bucket: { Ref: uiId },
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Allow',
            Principal: { Service: 'cloudfront.amazonaws.com' },
            Action: 's3:GetObject',
            Condition: {
              StringEquals: {
                'AWS:SourceArn': Match.objectLike({ 'Fn::Join': Match.anyValue() }),
              },
            },
          }),
        ]),
      },
    });
  });

  describe('/media/* (S16, ADR 0032)', () => {
    const behavior = distributionConfig.CacheBehaviors.find((b) => b['PathPattern'] === '/media/*');
    const origin = distributionConfig.Origins.find((o) => o.Id === behavior?.['TargetOriginId']);

    it('serves the media bucket (Data stack, by its name) through its own OAC', () => {
      expect(origin).toMatchObject({
        DomainName: `cdl-dev-x-media-${ACCOUNT}.s3.us-east-1.amazonaws.com`,
        OriginAccessControlId: {
          'Fn::GetAtt': [expect.stringMatching(/^MediaOac/) as unknown, 'Id'],
        },
        S3OriginConfig: { OriginAccessIdentity: '' },
      });
      // The bucket's read statement is the Data stack's (ADR 0016: no cross-stack policy).
      edge.resourceCountIs('AWS::S3::BucketPolicy', 1);
      expect(JSON.stringify(edge.toJSON())).not.toContain('Fn::ImportValue');
    });

    it('answers GET, HEAD and CORS preflights, uncompressed, with open CORS', () => {
      expect(behavior).toMatchObject({
        ViewerProtocolPolicy: 'redirect-to-https',
        AllowedMethods: ['GET', 'HEAD', 'OPTIONS'],
        CachedMethods: ['GET', 'HEAD', 'OPTIONS'],
        Compress: false,
        CachePolicyId: { Ref: expect.stringMatching(/^MediaCachePolicy/) as unknown },
        // Managed CORS-S3Origin: Origin and the preflight headers reach S3.
        OriginRequestPolicyId: '88a5eaf4-2fd4-4709-b370-b4c650ea3fcf',
        ResponseHeadersPolicyId: { Ref: expect.stringMatching(/^MediaHeaders/) as unknown },
      });
      expect(behavior).not.toHaveProperty('FunctionAssociations');
      edge.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
        ResponseHeadersPolicyConfig: {
          Name: 'cdl-dev-x-media',
          CorsConfig: {
            AccessControlAllowCredentials: false,
            AccessControlAllowHeaders: { Items: ['*'] },
            AccessControlAllowMethods: { Items: ['GET', 'HEAD', 'OPTIONS'] },
            AccessControlAllowOrigins: { Items: ['*'] },
            AccessControlExposeHeaders: {
              Items: ['Content-Length', 'Content-Range', 'Accept-Ranges'],
            },
            AccessControlMaxAgeSec: 86400,
            OriginOverride: true,
          },
          SecurityHeadersConfig: Match.objectLike({
            ContentTypeOptions: { Override: true },
            StrictTransportSecurity: Match.objectLike({ AccessControlMaxAgeSec: 63_072_000 }),
          }),
        },
      });
    });

    it('caches a year, keyed on the path only', () => {
      edge.hasResourceProperties('AWS::CloudFront::CachePolicy', {
        CachePolicyConfig: {
          Name: 'cdl-dev-x-media',
          DefaultTTL: 31_536_000,
          MaxTTL: 31_536_000,
          MinTTL: 0,
          ParametersInCacheKeyAndForwardedToOrigin: {
            HeadersConfig: { HeaderBehavior: 'none' },
            QueryStringsConfig: { QueryStringBehavior: 'none' },
            CookiesConfig: { CookieBehavior: 'none' },
            EnableAcceptEncodingGzip: false,
            EnableAcceptEncodingBrotli: false,
          },
        },
      });
    });

    it('exports the media base URL', () => {
      edge.hasOutput('MediaBaseUrl', {});
    });
  });

  it('uses PriceClass_100, HTTP/2 and HTTP/3, and IPv6', () => {
    expect(distributionConfig).toMatchObject({
      PriceClass: 'PriceClass_100',
      HttpVersion: 'http2and3',
      IPV6Enabled: true,
      Enabled: true,
    });
  });

  it('caches IIIF responses for a year, keyed on the forwarded host only', () => {
    edge.hasResourceProperties('AWS::CloudFront::CachePolicy', {
      CachePolicyConfig: {
        Name: 'cdl-dev-x-iiif-image',
        DefaultTTL: 31_536_000,
        MaxTTL: 31_536_000,
        MinTTL: 0,
        ParametersInCacheKeyAndForwardedToOrigin: {
          EnableAcceptEncodingGzip: true,
          EnableAcceptEncodingBrotli: true,
          HeadersConfig: { HeaderBehavior: 'whitelist', Headers: ['x-forwarded-host'] },
          QueryStringsConfig: { QueryStringBehavior: 'none' },
          CookiesConfig: { CookieBehavior: 'none' },
        },
      },
    });
  });

  it('adds HSTS, nosniff, frame denial and a referrer policy to every response', () => {
    edge.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: {
        Name: 'cdl-dev-x-security-headers',
        SecurityHeadersConfig: {
          StrictTransportSecurity: {
            AccessControlMaxAgeSec: 63_072_000,
            IncludeSubdomains: true,
            Override: true,
          },
          ContentTypeOptions: { Override: true },
          FrameOptions: { FrameOption: 'DENY', Override: true },
          ReferrerPolicy: { ReferrerPolicy: 'strict-origin-when-cross-origin', Override: true },
        },
      },
    });
    expect(distributionConfig.DefaultCacheBehavior['ResponseHeadersPolicyId']).toEqual({
      Ref: expect.stringMatching(/^UiSecurityHeaders/) as unknown,
    });
  });

  it('exports the outputs the integration tests, npm run deploy and npm run urls need', () => {
    for (const output of [
      'AdminUiUrl',
      'PublicApiBaseUrl',
      'AdminApiBaseUrl',
      'IiifPresentationBaseUrl',
      'CognitoDomainUrl',
      'DistributionId',
      'DistributionDomainName',
      'IiifImageBaseUrl',
      'IiifImageFunctionName',
      'IiifImageFunctionUrl',
      'UiBucketName',
    ]) {
      edge.hasOutput(output, {});
    }
  });
});

describe('forward-host CloudFront Function', () => {
  const [, fn] = find(
    (r) =>
      r.Type === 'AWS::CloudFront::Function' && r.Properties?.['Name'] === 'cdl-dev-x-forward-host',
    'forward-host function',
  );
  const code = String(fn.Properties?.['FunctionCode']);

  type Headers = Record<string, { value: string }>;
  const run = (headers: Headers): Headers => {
    // CloudFront Functions are plain ES5.1+ JavaScript; evaluate the handler as CloudFront would.
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const load = new Function(`${code}; return handler;`) as () => (event: unknown) => {
      headers: Headers;
    };
    const handler = load();
    return handler({ request: { headers } }).headers;
  };

  it('is a JS 2.0 viewer-request function named for the stage', () => {
    expect(fn.Properties).toMatchObject({
      Name: 'cdl-dev-x-forward-host',
      AutoPublish: true,
      FunctionConfig: { Runtime: 'cloudfront-js-2.0' },
    });
  });

  it('copies the viewer Host into X-Forwarded-Host', () => {
    expect(run({ host: { value: 'd111.cloudfront.net' } })).toEqual({
      host: { value: 'd111.cloudfront.net' },
      'x-forwarded-host': { value: 'd111.cloudfront.net' },
    });
  });

  it('overwrites an X-Forwarded-Host sent by the viewer', () => {
    expect(
      run({
        host: { value: 'd111.cloudfront.net' },
        'x-forwarded-host': { value: 'evil.example' },
      })['x-forwarded-host'],
    ).toEqual({ value: 'd111.cloudfront.net' });
  });
});
