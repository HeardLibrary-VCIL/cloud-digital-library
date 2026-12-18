import { Match, type Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { resourcesOf, synthStage, type CfnResourceJson } from './helpers.js';

const ACCOUNT = '123456789012';
const PURPOSES = ['access-logs', 'ingest', 'masters', 'derivatives', 'artifacts', 'media'] as const;

function buckets(template: Template): Map<string, [string, CfnResourceJson]> {
  const byName = new Map<string, [string, CfnResourceJson]>();
  for (const [id, resource] of resourcesOf(template)) {
    if (resource.Type !== 'AWS::S3::Bucket') continue;
    byName.set(String(resource.Properties?.['BucketName']), [id, resource]);
  }
  return byName;
}

function bucket(template: Template, stage: string, purpose: string): [string, CfnResourceJson] {
  const found = buckets(template).get(`cdl-${stage}-${purpose}-${ACCOUNT}`);
  if (!found) throw new Error(`no ${purpose} bucket`);
  return found;
}

function lifecycleRules(resource: CfnResourceJson): Record<string, unknown>[] {
  const config = resource.Properties?.['LifecycleConfiguration'] as
    { Rules: Record<string, unknown>[] } | undefined;
  return config?.Rules ?? [];
}

function policyStatementsFor(template: Template, bucketLogicalId: string): unknown[] {
  const policy = resourcesOf(template).find(
    ([, r]) =>
      r.Type === 'AWS::S3::BucketPolicy' &&
      JSON.stringify(r.Properties?.['Bucket']) === JSON.stringify({ Ref: bucketLogicalId }),
  );
  return (policy?.[1].Properties?.['PolicyDocument'] as { Statement: unknown[] }).Statement;
}

describe('Data stack buckets', () => {
  const dev = synthStage('dev-x').templates.data;

  it('creates the six stage buckets, named cdl-<stage>-<purpose>-<account>', () => {
    expect([...buckets(dev).keys()].sort()).toEqual(
      PURPOSES.map((p) => `cdl-dev-x-${p}-${ACCOUNT}`).sort(),
    );
  });

  it('blocks public access, enforces bucket-owner ownership and SSE-S3 on every bucket', () => {
    for (const [, [, resource]] of buckets(dev)) {
      expect(resource.Properties).toMatchObject({
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [
            { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
          ],
        },
      });
    }
  });

  it('denies plain HTTP and TLS below 1.2 on every bucket', () => {
    for (const [, [logicalId]] of buckets(dev)) {
      expect(policyStatementsFor(dev, logicalId)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            Effect: 'Deny',
            Action: 's3:*',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
          expect.objectContaining({
            Effect: 'Deny',
            Action: 's3:*',
            Condition: { NumericLessThan: { 's3:TlsVersion': 1.2 } },
          }),
        ]),
      );
    }
  });

  it('aborts incomplete multipart uploads after 7 days everywhere', () => {
    for (const [, [, resource]] of buckets(dev)) {
      expect(lifecycleRules(resource)).toContainEqual(
        expect.objectContaining({ AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 } }),
      );
    }
  });

  it('expires ingest uploads after 30 days and access logs with the log retention', () => {
    expect(lifecycleRules(bucket(dev, 'dev-x', 'ingest')[1])).toContainEqual(
      expect.objectContaining({ ExpirationInDays: 30, Status: 'Enabled' }),
    );
    expect(lifecycleRules(bucket(dev, 'dev-x', 'access-logs')[1])).toContainEqual(
      expect.objectContaining({ ExpirationInDays: 14 }),
    );
    const demo = synthStage('demo').templates.data;
    expect(lifecycleRules(bucket(demo, 'demo', 'access-logs')[1])).toContainEqual(
      expect.objectContaining({ ExpirationInDays: 30 }),
    );
  });

  it('expires exports from the artifacts bucket after 30 days', () => {
    expect(lifecycleRules(bucket(dev, 'dev-x', 'artifacts')[1])).toContainEqual(
      expect.objectContaining({ ExpirationInDays: 30, Prefix: 'exports/', Status: 'Enabled' }),
    );
  });

  it('lets browsers PUT presigned uploads into the ingest bucket from CloudFront (and Vite on dev)', () => {
    const cors = (template: typeof dev, stage: string) =>
      (
        bucket(template, stage, 'ingest')[1].Properties?.['CorsConfiguration'] as {
          CorsRules: unknown[];
        }
      ).CorsRules;
    expect(cors(dev, 'dev-x')).toEqual([
      {
        AllowedMethods: ['PUT'],
        AllowedOrigins: ['https://*.cloudfront.net', 'http://localhost:5173'],
        AllowedHeaders: ['content-type'],
        ExposedHeaders: ['ETag'],
        MaxAge: 3600,
      },
    ]);
    const test = synthStage('test').templates.data;
    expect(cors(test, 'test')).toEqual([
      expect.objectContaining({ AllowedOrigins: ['https://*.cloudfront.net'] }),
    ]);
    for (const purpose of ['masters', 'derivatives', 'artifacts', 'access-logs']) {
      expect(bucket(dev, 'dev-x', purpose)[1].Properties?.['CorsConfiguration'], purpose).toBe(
        undefined,
      );
    }
  });

  it('versions masters and expires noncurrent versions after 30 days outside demo', () => {
    const [, masters] = bucket(dev, 'dev-x', 'masters');
    expect(masters.Properties?.['VersioningConfiguration']).toEqual({ Status: 'Enabled' });
    expect(lifecycleRules(masters)).toContainEqual(
      expect.objectContaining({ NoncurrentVersionExpiration: { NoncurrentDays: 30 } }),
    );
    for (const purpose of ['ingest', 'derivatives', 'artifacts', 'access-logs']) {
      expect(bucket(dev, 'dev-x', purpose)[1].Properties).not.toHaveProperty(
        'VersioningConfiguration',
      );
    }

    const demo = synthStage('demo').templates.data;
    const [, demoMasters] = bucket(demo, 'demo', 'masters');
    expect(demoMasters.Properties?.['VersioningConfiguration']).toEqual({ Status: 'Enabled' });
    expect(JSON.stringify(lifecycleRules(demoMasters))).not.toContain('NoncurrentVersion');
  });

  it('sends server access logs of every bucket but the log bucket to the log bucket', () => {
    const [logsId, logs] = bucket(dev, 'dev-x', 'access-logs');
    expect(logs.Properties).not.toHaveProperty('LoggingConfiguration');
    for (const purpose of ['ingest', 'masters', 'derivatives', 'artifacts', 'media']) {
      expect(bucket(dev, 'dev-x', purpose)[1].Properties?.['LoggingConfiguration']).toEqual({
        DestinationBucketName: { Ref: logsId },
        LogFilePrefix: `${purpose}/`,
      });
    }
  });

  it('lets S3 log delivery write only for this account’s cdl-<stage>-* buckets', () => {
    const [logsId] = bucket(dev, 'dev-x', 'access-logs');
    expect(policyStatementsFor(dev, logsId)).toContainEqual(
      expect.objectContaining({
        Sid: 'AllowStageServerAccessLogs',
        Effect: 'Allow',
        Principal: { Service: 'logging.s3.amazonaws.com' },
        Action: 's3:PutObject',
        Condition: {
          StringEquals: { 'aws:SourceAccount': ACCOUNT },
          ArnLike: { 'aws:SourceArn': 'arn:aws:s3:::cdl-dev-x-*' },
        },
      }),
    );
  });

  it('exports every bucket name', () => {
    for (const output of [
      'AccessLogsBucketName',
      'IngestBucketName',
      'MastersBucketName',
      'DerivativesBucketName',
      'ArtifactsBucketName',
      'MediaBucketName',
    ]) {
      dev.hasOutput(output, {});
    }
  });

  it("lets this account's CloudFront distributions read media/* and nothing else (ADR 0032)", () => {
    const [mediaId] = bucket(dev, 'dev-x', 'media');
    const statements = policyStatementsFor(dev, mediaId) as Record<string, unknown>[];
    const readers = statements.filter((s) => JSON.stringify(s['Principal']).includes('cloudfront'));
    expect(readers).toEqual([
      {
        Sid: 'AllowAccountCloudFrontReadMedia',
        Effect: 'Allow',
        Principal: { Service: 'cloudfront.amazonaws.com' },
        Action: 's3:GetObject',
        Resource: { 'Fn::Join': ['', [{ 'Fn::GetAtt': [mediaId, 'Arn'] }, '/media/*']] },
        Condition: {
          StringEquals: { 'aws:SourceAccount': ACCOUNT },
          ArnLike: { 'aws:SourceArn': `arn:aws:cloudfront::${ACCOUNT}:distribution/*` },
        },
      },
    ]);
  });

  it('answers CORS preflights for media GETs from any origin', () => {
    expect(bucket(dev, 'dev-x', 'media')[1].Properties?.['CorsConfiguration']).toEqual({
      CorsRules: [
        {
          AllowedMethods: ['GET', 'HEAD'],
          AllowedOrigins: ['*'],
          AllowedHeaders: ['*'],
          ExposedHeaders: ['Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag'],
          MaxAge: 86400,
        },
      ],
    });
  });
});

describe('Data stack removal per stage', () => {
  it('dev: deletes and empties buckets on stack deletion', () => {
    const { templates, stacks } = synthStage('dev-x');
    for (const [, [, resource]] of buckets(templates.data)) {
      expect(resource.DeletionPolicy).toBe('Delete');
    }
    templates.data.resourceCountIs('Custom::S3AutoDeleteObjects', PURPOSES.length);
    expect(stacks.data.terminationProtection).toBe(false);
  });

  it('dev: the auto-delete provider logs to a stage-owned group and cannot create groups', () => {
    const data = synthStage('dev-x').templates.data;
    data.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: '/cdl-dev-x/custom-resource/s3-auto-delete-objects/data',
      RetentionInDays: 14,
    });
    const roles = resourcesOf(data).filter(([id]) =>
      id.startsWith('CustomS3AutoDeleteObjectsCustomResourceProviderRole'),
    );
    expect(roles).toHaveLength(1);
    const props = roles[0]?.[1].Properties ?? {};
    expect(props).not.toHaveProperty('ManagedPolicyArns');
    expect(props['Policies']).toEqual([
      {
        PolicyName: 'WriteOwnLogGroup',
        PolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
              Resource: {
                'Fn::GetAtt': [expect.stringMatching(/^S3AutoDeleteObjectsLogs/) as unknown, 'Arn'],
              },
            },
          ],
        },
      },
    ]);
    expect(JSON.stringify(data.toJSON())).not.toContain('logs:CreateLogGroup');
  });

  it('test: deletes buckets but never empties them automatically', () => {
    const data = synthStage('test').templates.data;
    data.resourceCountIs('Custom::S3AutoDeleteObjects', 0);
    // No auto-delete provider; the migrator and the Trigger provider (S1) are the only functions.
    expect(
      resourcesOf(data).filter(
        ([id, resource]) =>
          resource.Type === 'AWS::Lambda::Function' && id.startsWith('CustomS3AutoDeleteObjects'),
      ),
    ).toEqual([]);
    for (const [, [, resource]] of buckets(data)) {
      expect(resource.DeletionPolicy).toBe('Delete');
    }
  });

  it('demo: retains buckets and turns on termination protection', () => {
    const { templates, stacks } = synthStage('demo');
    templates.data.resourceCountIs('Custom::S3AutoDeleteObjects', 0);
    for (const [, [, resource]] of buckets(templates.data)) {
      expect(resource.DeletionPolicy).toBe('Retain');
    }
    expect(stacks.data.terminationProtection).toBe(true);
    templates.data.hasResource('AWS::S3::Bucket', {
      UpdateReplacePolicy: 'Retain',
      Properties: Match.objectLike({ BucketName: `cdl-demo-masters-${ACCOUNT}` }),
    });
  });
});
