import { Match } from 'aws-cdk-lib/assertions';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { openApiOperations } from '../lib/constructs/http-api-with-auth.js';
import { ADMIN_OPENAPI_FILE } from '../lib/stacks/api-stack.js';
import { resourcesOf, synthStage, type CfnResourceJson } from './helpers.js';

/** Logical ID of the single resource of `type` in the template. */
function only(resources: [string, CfnResourceJson][], type: string): [string, CfnResourceJson] {
  const matching = resources.filter(([, resource]) => resource.Type === type);
  expect(matching, type).toHaveLength(1);
  const [first] = matching;
  if (first === undefined) throw new Error(`no ${type}`);
  return first;
}

describe('Api stack: Admin HTTP API (S4)', () => {
  const synthesized = synthStage('dev-x');
  const api = synthesized.templates.api;
  const resources = resourcesOf(api);
  const document = JSON.parse(readFileSync(ADMIN_OPENAPI_FILE, 'utf8')) as {
    paths: Record<string, Record<string, unknown>>;
  };
  const documented = Object.entries(document.paths)
    .flatMap(([path, item]) =>
      Object.keys(item).map((method) => `${method.toUpperCase()} /api/admin/v1${path}`),
    )
    .sort();

  const adminRoutes = resources.filter(
    ([, r]) =>
      r.Type === 'AWS::ApiGatewayV2::Route' &&
      String(r.Properties?.['RouteKey']).includes(' /api/admin/'),
  );
  const adminFunctionId = resources.find(
    ([, r]) =>
      r.Type === 'AWS::Lambda::Function' &&
      r.Properties?.['FunctionName'] === 'cdl-dev-x-admin-api',
  )?.[0];

  it('creates exactly one route per OpenAPI operation, and no catch-all route', () => {
    const routeKeys = adminRoutes.map(([, r]) => String(r.Properties?.['RouteKey'])).sort();
    expect(documented.length).toBe(41);
    expect(routeKeys).toEqual(documented);
    // The bulk publication and membership operations (ADR 0044).
    expect(routeKeys).toEqual(
      expect.arrayContaining([
        'POST /api/admin/v1/works/publish',
        'POST /api/admin/v1/works/unpublish',
        'POST /api/admin/v1/collections/{id}/add-works',
        'POST /api/admin/v1/collections/{id}/remove-works',
      ]),
    );
    expect(routeKeys.some((key) => key.includes('$default') || key.includes('{proxy+}'))).toBe(
      false,
    );
    expect(openApiOperations(ADMIN_OPENAPI_FILE).basePath).toBe('/api/admin/v1');
  });

  it('puts the Cognito JWT authorizer on every route', () => {
    const [authorizerId] = only(resources, 'AWS::ApiGatewayV2::Authorizer');
    for (const [id, route] of adminRoutes) {
      expect(route.Properties?.['AuthorizationType'], id).toBe('JWT');
      expect(route.Properties?.['AuthorizerId'], id).toEqual({ Ref: authorizerId });
    }
  });

  it('validates tokens of the stage pool for the admin UI client only', () => {
    api.hasResourceProperties('AWS::ApiGatewayV2::Authorizer', {
      AuthorizerType: 'JWT',
      Name: 'cdl-dev-x-admin-api-cognito',
      IdentitySource: ['$request.header.Authorization'],
      JwtConfiguration: {
        Audience: [
          {
            'Fn::GetStackOutput': Match.objectLike({
              StackName: 'Cdl-dev-x-Data',
              OutputName: Match.stringLikeRegexp('AdminUiClient'),
            }),
          },
        ],
        Issuer: {
          'Fn::Join': [
            '',
            [
              'https://cognito-idp.us-east-1.amazonaws.com/',
              {
                'Fn::GetStackOutput': Match.objectLike({
                  StackName: 'Cdl-dev-x-Data',
                  OutputName: Match.stringLikeRegexp('UserPool'),
                }),
              },
            ],
          ],
        },
      },
    });
  });

  it('integrates every route with the admin-api Lambda (payload v2) through one permission', () => {
    const integrations = resources.filter(
      ([, r]) =>
        r.Type === 'AWS::ApiGatewayV2::Integration' &&
        JSON.stringify(r.Properties?.['IntegrationUri']).includes(String(adminFunctionId)),
    );
    expect(integrations).toHaveLength(1);
    const [[integrationId] = ['']] = integrations;
    api.hasResourceProperties('AWS::ApiGatewayV2::Integration', {
      IntegrationType: 'AWS_PROXY',
      PayloadFormatVersion: '2.0',
      IntegrationUri: { 'Fn::GetAtt': [adminFunctionId, 'Arn'] },
    });
    for (const [, route] of adminRoutes) {
      expect(route.Properties?.['Target']).toEqual({
        'Fn::Join': ['', ['integrations/', { Ref: integrationId }]],
      });
    }
    expect(
      resources.filter(
        ([, r]) =>
          r.Type === 'AWS::Lambda::Permission' &&
          JSON.stringify(r.Properties?.['FunctionName']).includes(String(adminFunctionId)),
      ),
    ).toHaveLength(1);
    api.hasResourceProperties('AWS::Lambda::Permission', {
      Principal: 'apigateway.amazonaws.com',
      SourceArn: Match.objectLike({
        'Fn::Join': ['', Match.arrayWith([Match.stringLikeRegexp('execute-api:us-east-1')])],
      }),
    });
  });

  it('runs the function as a standard CdlFunction sized per the plan (1 GB, 29 s)', () => {
    api.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'cdl-dev-x-admin-api',
      Runtime: 'nodejs24.x',
      Architectures: ['arm64'],
      MemorySize: 1024,
      Timeout: 29,
      TracingConfig: { Mode: 'Active' },
      Environment: {
        Variables: Match.objectLike({
          CDL_DB_CLUSTER_ARN: Match.anyValue(),
          CDL_DB_SECRET_ARN: Match.anyValue(),
          CDL_DB_NAME: 'cdl',
        }),
      },
    });
  });

  it('grants the Data API, upload and download signing, the validator, the workflow and the jobs, and nothing else', () => {
    const role = resources.find(([id]) => id === adminFunctionId)?.[1].Properties?.['Role'] as {
      'Fn::GetAtt': [string, string];
    };
    const [, policy] = only(
      resources.filter(
        ([, r]) =>
          JSON.stringify(r.Properties?.['Roles']) ===
          JSON.stringify([{ Ref: role['Fn::GetAtt'][0] }]),
      ),
      'AWS::IAM::Policy',
    );
    const statements = (
      policy.Properties?.['PolicyDocument'] as {
        Statement: { Action: string | string[]; Resource: unknown; Sid?: string }[];
      }
    ).Statement;
    const wildcard = statements.filter((s) => s.Resource === '*').flatMap((s) => s.Action);
    expect(wildcard.sort()).toEqual(['xray:PutTelemetryRecords', 'xray:PutTraceSegments']);
    const actions = statements.flatMap((s) => s.Action).sort();
    expect(actions).toEqual(
      [
        'lambda:InvokeFunction',
        'lambda:InvokeFunction',
        // The outbox relay nudge (S11a).
        'lambda:InvokeFunction',
        'rds-data:BatchExecuteStatement',
        'rds-data:BeginTransaction',
        'rds-data:CommitTransaction',
        'rds-data:ExecuteStatement',
        'rds-data:RollbackTransaction',
        's3:GetObject',
        's3:PutObject',
        's3:PutObject',
        'secretsmanager:DescribeSecret',
        'secretsmanager:GetSecretValue',
        'states:StartExecution',
        'xray:PutTelemetryRecords',
        'xray:PutTraceSegments',
      ].sort(),
    );
    expect(statements.find((s) => s.Sid === 'StartBatchProcessing')?.Resource).toBe(
      'arn:aws:states:us-east-1:123456789012:stateMachine:cdl-dev-x-ingest-batch',
    );
    expect(statements.find((s) => s.Sid === 'SignBatchUploads')?.Resource).toBe(
      'arn:aws:s3:::cdl-dev-x-ingest-123456789012/batches/*',
    );
    expect(statements.find((s) => s.Sid === 'StartBatchValidation')?.Resource).toBe(
      'arn:aws:lambda:us-east-1:123456789012:function:cdl-dev-x-ingest-validate',
    );
    expect(statements.find((s) => s.Sid === 'SignImportSheetUploads')?.Resource).toBe(
      'arn:aws:s3:::cdl-dev-x-ingest-123456789012/imports/*',
    );
    expect(statements.find((s) => s.Sid === 'SignExportDownloads')).toMatchObject({
      Action: 's3:GetObject',
      Resource: 'arn:aws:s3:::cdl-dev-x-artifacts-123456789012/exports/*',
    });
    expect(statements.find((s) => s.Sid === 'StartMetadataJobs')?.Resource).toBe(
      'arn:aws:lambda:us-east-1:123456789012:function:cdl-dev-x-metadata-jobs',
    );
    expect(JSON.stringify(statements)).not.toMatch(/"states:(?!StartExecution")|events:|s3:Delete/);
  });

  it('tells the function where uploads go and which validator and workflow to start', () => {
    api.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'cdl-dev-x-admin-api',
      Environment: {
        Variables: Match.objectLike({
          CDL_INGEST_BUCKET: 'cdl-dev-x-ingest-123456789012',
          CDL_INGEST_VALIDATOR_FUNCTION: 'cdl-dev-x-ingest-validate',
          CDL_INGEST_STATE_MACHINE:
            'arn:aws:states:us-east-1:123456789012:stateMachine:cdl-dev-x-ingest-batch',
          CDL_ARTIFACTS_BUCKET: 'cdl-dev-x-artifacts-123456789012',
          CDL_METADATA_JOBS_FUNCTION: 'cdl-dev-x-metadata-jobs',
        }),
      },
    });
    expect(synthesized.stacks.api.dependencies.map((s) => s.stackName)).toContain(
      'Cdl-dev-x-Ingest',
    );
  });

  it('throttles the stage and writes JSON access logs with retention', () => {
    api.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      StageName: '$default',
      AutoDeploy: true,
      DefaultRouteSettings: {
        ThrottlingRateLimit: 20,
        ThrottlingBurstLimit: 40,
      },
      AccessLogSettings: {
        DestinationArn: Match.anyValue(),
        Format: Match.stringLikeRegexp('"requestId":"\\$context.requestId"'),
      },
    });
    api.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: '/cdl-dev-x/api/admin-api',
      RetentionInDays: 14,
    });
  });

  it('throttles demo at 60 rps (burst 120) for the load test, and share at 20 (40)', () => {
    const throttle = (name: string) =>
      Object.values(
        synthStage(name).templates.api.findResources('AWS::ApiGatewayV2::Stage'),
      ).flatMap((stage) => {
        const props = stage['Properties'] as { AccessLogSettings?: { DestinationArn?: unknown } };
        return JSON.stringify(props.AccessLogSettings?.DestinationArn).includes('AdminApi')
          ? [(stage['Properties'] as { DefaultRouteSettings?: unknown }).DefaultRouteSettings]
          : [];
      });
    expect(throttle('demo')).toEqual([{ ThrottlingRateLimit: 60, ThrottlingBurstLimit: 120 }]);
    expect(throttle('share')).toEqual([{ ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 }]);
  });

  it('updates the function only after the migrator Trigger ran', () => {
    expect(synthesized.stacks.api.dependencies.map((s) => s.stackName)).toContain('Cdl-dev-x-Data');
    const trigger = synthesized.stacks.data.migrationTrigger;
    const fn = synthesized.stacks.api.adminFunction.function;
    expect(fn.node.dependencies).toContain(trigger);
  });

  it('outputs the base URL of the Admin API', () => {
    api.hasOutput('AdminApiUrl', {
      Value: {
        'Fn::Join': ['', Match.arrayWith(['/api/admin/v1'])],
      },
    });
  });
});

describe('Data stack: Cognito user pool (S4)', () => {
  const dev = synthStage('dev-x').templates.data;
  const demo = synthStage('demo').templates.data;

  it('is an admin-only pool with a strong password policy, optional TOTP and email recovery', () => {
    dev.hasResourceProperties('AWS::Cognito::UserPool', {
      UserPoolName: 'cdl-dev-x-users',
      UserPoolTier: 'ESSENTIALS',
      AdminCreateUserConfig: Match.objectLike({ AllowAdminCreateUserOnly: true }),
      AliasAttributes: ['email'],
      UsernameConfiguration: { CaseSensitive: false },
      MfaConfiguration: 'OPTIONAL',
      EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
      Policies: {
        PasswordPolicy: {
          MinimumLength: 12,
          RequireLowercase: true,
          RequireUppercase: true,
          RequireNumbers: true,
          RequireSymbols: true,
          TemporaryPasswordValidityDays: 3,
        },
      },
      AccountRecoverySetting: { RecoveryMechanisms: [{ Name: 'verified_email', Priority: 1 }] },
      DeletionProtection: 'INACTIVE',
    });
    expect(resourcesOf(dev).filter(([, r]) => r.Type === 'AWS::Cognito::IdentityPool')).toEqual([]);
    expect(
      resourcesOf(dev).filter(([, r]) => r.Type === 'AWS::Cognito::UserPoolIdentityProvider'),
    ).toEqual([]);
  });

  it('has the admin, editor and viewer groups in that precedence', () => {
    const groups = resourcesOf(dev)
      .filter(([, r]) => r.Type === 'AWS::Cognito::UserPoolGroup')
      .map(([, r]) => [r.Properties?.['GroupName'], r.Properties?.['Precedence']]);
    expect(groups.sort()).toEqual([
      ['admin', 0],
      ['editor', 1],
      ['viewer', 2],
    ]);
  });

  it('has one public client without OAuth flows (S8 adds code + PKCE)', () => {
    dev.resourceCountIs('AWS::Cognito::UserPoolClient', 1);
    dev.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'cdl-dev-x-admin-ui',
      GenerateSecret: false,
      AllowedOAuthFlowsUserPoolClient: false,
      PreventUserExistenceErrors: 'ENABLED',
      EnableTokenRevocation: true,
      ExplicitAuthFlows: [
        'ALLOW_ADMIN_USER_PASSWORD_AUTH',
        'ALLOW_USER_SRP_AUTH',
        'ALLOW_REFRESH_TOKEN_AUTH',
      ],
      AccessTokenValidity: 60,
    });
  });

  it('protects the demo pool and allows no password-only admin auth there', () => {
    demo.hasResourceProperties('AWS::Cognito::UserPool', { DeletionProtection: 'ACTIVE' });
    demo.hasResource('AWS::Cognito::UserPool', { DeletionPolicy: 'Retain' });
    dev.hasResource('AWS::Cognito::UserPool', { DeletionPolicy: 'Delete' });
    demo.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ExplicitAuthFlows: ['ALLOW_USER_SRP_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH'],
    });
  });

  it('outputs what the integration tests and the UI need', () => {
    for (const name of ['UserPoolId', 'UserPoolArn', 'UserPoolProviderUrl', 'AdminUiClientId']) {
      dev.hasOutput(name, {});
    }
  });
});

describe('Api stack: metadata-jobs function (S9)', () => {
  const synthesized = synthStage('dev-x');
  const api = synthesized.templates.api;
  const resources = resourcesOf(api);
  const [functionId, fn] = resources.find(
    ([, r]) =>
      r.Type === 'AWS::Lambda::Function' &&
      r.Properties?.['FunctionName'] === 'cdl-dev-x-metadata-jobs',
  ) ?? ['', { Type: '' }];

  it('runs as a standard CdlFunction sized per the plan (2 GB, 15 min)', () => {
    expect(fn.Properties).toMatchObject({
      Runtime: 'nodejs24.x',
      Architectures: ['arm64'],
      MemorySize: 2048,
      Timeout: 900,
      TracingConfig: { Mode: 'Active' },
      Environment: {
        Variables: expect.objectContaining({
          CDL_INGEST_BUCKET: 'cdl-dev-x-ingest-123456789012',
          CDL_ARTIFACTS_BUCKET: 'cdl-dev-x-artifacts-123456789012',
          CDL_DB_NAME: 'cdl',
        }) as unknown,
      },
    });
    expect(fn.Properties?.['MemorySize']).toBeLessThanOrEqual(3008);
  });

  it('is invoked without retries; queued jobs expire after 15 minutes into an alarmed DLQ', () => {
    api.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
      FunctionName: { Ref: functionId },
      MaximumRetryAttempts: 0,
      MaximumEventAgeInSeconds: 900,
      DestinationConfig: {
        OnFailure: { Destination: Match.objectLike({ 'Fn::GetAtt': Match.anyValue() }) },
      },
    });
    api.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'cdl-dev-x-metadata-jobs-dlq',
      SqsManagedSseEnabled: true,
    });
    api.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'cdl-dev-x-metadata-jobs-dlq-not-empty',
      Threshold: 1,
    });
  });

  it('may read import sheets, write exports and use the Data API, and nothing else', () => {
    const role = fn.Properties?.['Role'] as { 'Fn::GetAtt': [string, string] };
    const [, policy] = only(
      resources.filter(
        ([, r]) =>
          JSON.stringify(r.Properties?.['Roles']) ===
          JSON.stringify([{ Ref: role['Fn::GetAtt'][0] }]),
      ),
      'AWS::IAM::Policy',
    );
    const statements = (
      policy.Properties?.['PolicyDocument'] as {
        Statement: {
          Action: string | string[];
          Resource: unknown;
          Sid?: string;
          Condition?: unknown;
        }[];
      }
    ).Statement;
    const s3 = statements.filter((s) => JSON.stringify(s.Action).includes('s3:'));
    expect(s3.map((s) => [s.Sid, s.Action, s.Resource])).toEqual([
      ['ReadImportSheets', 's3:GetObject', 'arn:aws:s3:::cdl-dev-x-ingest-123456789012/imports/*'],
      ['ListImportSheets', 's3:ListBucket', 'arn:aws:s3:::cdl-dev-x-ingest-123456789012'],
      [
        'WriteExports',
        ['s3:AbortMultipartUpload', 's3:PutObject'],
        'arn:aws:s3:::cdl-dev-x-artifacts-123456789012/exports/*',
      ],
    ]);
    expect(s3[1]?.Condition).toEqual({ StringLike: { 's3:prefix': ['imports/*'] } });
    const others = statements
      .filter((s) => !JSON.stringify(s.Action).includes('s3:'))
      .flatMap((s) => s.Action)
      .sort();
    expect(others).toEqual(
      [
        // The outbox relay nudge after an import (S11a).
        'lambda:InvokeFunction',
        'rds-data:BatchExecuteStatement',
        'rds-data:BeginTransaction',
        'rds-data:CommitTransaction',
        'rds-data:ExecuteStatement',
        'rds-data:RollbackTransaction',
        'secretsmanager:DescribeSecret',
        'secretsmanager:GetSecretValue',
        'sqs:GetQueueAttributes',
        'sqs:GetQueueUrl',
        'sqs:SendMessage',
        'xray:PutTelemetryRecords',
        'xray:PutTraceSegments',
      ].sort(),
    );
  });

  it('updates only after the migrator Trigger ran', () => {
    const trigger = synthesized.stacks.data.migrationTrigger;
    const jobs = synthesized.stacks.api.metadataJobs.function.function;
    expect(jobs.node.dependencies).toContain(trigger);
  });
});
