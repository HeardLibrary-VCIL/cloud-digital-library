import { Match } from 'aws-cdk-lib/assertions';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PUBLIC_API_THROTTLE, PUBLIC_OPENAPI_FILE } from '../lib/stacks/api-stack.js';
import { IIIF_PRESENTATION_PATH, PUBLIC_API_PATH } from '../lib/stacks/edge-stack.js';
import { resourcesOf, synthStage, type CfnResourceJson } from './helpers.js';

/** CloudFront's managed AllViewerExceptHostHeader origin request policy. */
const ALL_VIEWER_EXCEPT_HOST_HEADER = 'b689b0a8-53d0-40ab-baf2-68738e2966ac';

const synthesized = synthStage('dev-x');
const { api, edge } = synthesized.templates;
const apiResources = resourcesOf(api);

function byName(type: string, property: string, name: string): [string, CfnResourceJson] {
  const found = apiResources.find(
    ([, r]) => r.Type === type && JSON.stringify(r.Properties?.[property]) === JSON.stringify(name),
  );
  if (found === undefined) throw new Error(`no ${type} ${name}`);
  return found;
}

const [functionId, publicFunction] = byName(
  'AWS::Lambda::Function',
  'FunctionName',
  'cdl-dev-x-public-api',
);
const [apiId] = byName('AWS::ApiGatewayV2::Api', 'Name', 'cdl-dev-x-public-api');
const routes = apiResources.filter(
  ([, r]) =>
    r.Type === 'AWS::ApiGatewayV2::Route' &&
    JSON.stringify(r.Properties?.['ApiId']) === JSON.stringify({ Ref: apiId }),
);

describe('Api stack: Public HTTP API (S6)', () => {
  it('creates one anonymous GET route per operation of openapi/public.json', () => {
    const document = JSON.parse(readFileSync(PUBLIC_OPENAPI_FILE, 'utf8')) as {
      paths: Record<string, Record<string, unknown>>;
    };
    const documented = Object.entries(document.paths)
      .flatMap(([path, item]) =>
        Object.keys(item).map((method) => `${method.toUpperCase()} /api/v1${path}`),
      )
      .sort();
    expect(routes.map(([, r]) => String(r.Properties?.['RouteKey'])).sort()).toEqual(documented);
    expect(documented).toEqual([
      'GET /api/v1/collections',
      'GET /api/v1/collections/{id}',
      'GET /api/v1/health',
      'GET /api/v1/iiif/collections/{id}',
      'GET /api/v1/iiif/manifests/{id}',
      'GET /api/v1/search',
      'GET /api/v1/search/facets/{facet}',
      'GET /api/v1/suggest',
      'GET /api/v1/works/{id}',
    ]);
    for (const [id, route] of routes) {
      expect(route.Properties?.['AuthorizationType'] ?? 'NONE', id).toBe('NONE');
      expect(route.Properties).not.toHaveProperty('AuthorizerId');
    }
  });

  it('integrates the routes with the public-api Lambda only', () => {
    const integrations = apiResources.filter(
      ([, r]) =>
        r.Type === 'AWS::ApiGatewayV2::Integration' &&
        JSON.stringify(r.Properties?.['ApiId']) === JSON.stringify({ Ref: apiId }),
    );
    expect(integrations).toHaveLength(1);
    expect(integrations[0]?.[1].Properties).toMatchObject({
      IntegrationType: 'AWS_PROXY',
      PayloadFormatVersion: '2.0',
      IntegrationUri: { 'Fn::GetAtt': [functionId, 'Arn'] },
    });
  });

  it('runs a standard CdlFunction (1 GB, 29 s, arm64) on the Data API', () => {
    expect(publicFunction.Properties).toMatchObject({
      Runtime: 'nodejs24.x',
      Architectures: ['arm64'],
      MemorySize: 1024,
      Timeout: 29,
      Environment: {
        Variables: expect.objectContaining({
          CDL_DB_CLUSTER_ARN: expect.anything() as unknown,
          CDL_DB_SECRET_ARN: expect.anything() as unknown,
          CDL_DB_NAME: 'cdl',
          POWERTOOLS_SERVICE_NAME: 'public-api',
          // Search with image results (S14b): queries are embedded for the Nova MME rows.
          CDL_CONTENT_SEARCH: 'nova-mme-3072',
        }) as unknown,
      },
    });
    const role = (publicFunction.Properties?.['Role'] as { 'Fn::GetAtt': [string] })[
      'Fn::GetAtt'
    ][0];
    const policies = apiResources.filter(
      ([, r]) =>
        r.Type === 'AWS::IAM::Policy' &&
        JSON.stringify(r.Properties?.['Roles']) === JSON.stringify([{ Ref: role }]),
    );
    const statements = policies.flatMap(
      ([, p]) =>
        (
          p.Properties?.['PolicyDocument'] as {
            Statement: { Sid?: string; Action: string | string[]; Resource: unknown }[];
          }
        ).Statement,
    );
    const actions = statements.flatMap((s) => s.Action).sort();
    // The one model its searches may call, by ARN: anonymous callers cannot reach any other.
    expect(statements.find((s) => s.Sid === 'EmbedSearchQueries')).toMatchObject({
      Action: 'bedrock:InvokeModel',
      Resource:
        'arn:aws:bedrock:us-east-1::foundation-model/amazon.nova-2-multimodal-embeddings-v1:0',
    });
    expect(actions).toEqual(
      [
        'bedrock:InvokeModel',
        'rds-data:BatchExecuteStatement',
        'rds-data:BeginTransaction',
        'rds-data:CommitTransaction',
        'rds-data:ExecuteStatement',
        'rds-data:RollbackTransaction',
        'secretsmanager:DescribeSecret',
        'secretsmanager:GetSecretValue',
        'xray:PutTelemetryRecords',
        'xray:PutTraceSegments',
      ].sort(),
    );
  });

  it('updates the function only after the migrator Trigger ran', () => {
    expect(synthesized.stacks.api.publicFunction.function.node.dependencies).toContain(
      synthesized.stacks.data.migrationTrigger,
    );
  });

  it('throttles at 50 rps (burst 100), logs access and answers CORS preflights', () => {
    api.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      ApiId: { Ref: apiId },
      StageName: '$default',
      DefaultRouteSettings: {
        ThrottlingRateLimit: PUBLIC_API_THROTTLE.rateLimit,
        ThrottlingBurstLimit: PUBLIC_API_THROTTLE.burstLimit,
      },
    });
    expect(PUBLIC_API_THROTTLE).toEqual({ rateLimit: 50, burstLimit: 100 });
    api.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: '/cdl-dev-x/api/public-api',
      RetentionInDays: 14,
    });
    api.hasResourceProperties('AWS::ApiGatewayV2::Api', {
      Name: 'cdl-dev-x-public-api',
      CorsConfiguration: { AllowOrigins: ['*'], AllowMethods: ['GET', 'HEAD'], MaxAge: 86400 },
    });
  });

  it('outputs the API URL and function name', () => {
    api.hasOutput('PublicApiUrl', { Value: { 'Fn::Join': ['', Match.arrayWith(['/api/v1'])] } });
    api.hasOutput('PublicApiFunctionName', {});
  });
});

describe('Edge stack: /api/v1/* behaviour (S6)', () => {
  const [, distribution] = resourcesOf(edge).find(
    ([, r]) => r.Type === 'AWS::CloudFront::Distribution',
  ) ?? ['', { Type: '' }];
  const config = distribution.Properties?.['DistributionConfig'] as {
    CacheBehaviors: Record<string, unknown>[];
    Origins: { Id: string; DomainName: unknown; CustomOriginConfig?: unknown }[];
  };
  const behavior = config.CacheBehaviors.find((b) => b['PathPattern'] === PUBLIC_API_PATH);

  it('routes /api/v1/* to the HTTP API over HTTPS without forwarding the Host header', () => {
    expect(PUBLIC_API_PATH).toBe('/api/v1/*');
    expect(behavior).toMatchObject({
      ViewerProtocolPolicy: 'redirect-to-https',
      AllowedMethods: ['GET', 'HEAD', 'OPTIONS'],
      CachedMethods: ['GET', 'HEAD'],
      Compress: true,
      OriginRequestPolicyId: ALL_VIEWER_EXCEPT_HOST_HEADER,
      CachePolicyId: { Ref: expect.stringMatching(/^PublicApiCachePolicy/) as unknown },
      ResponseHeadersPolicyId: { Ref: expect.stringMatching(/^PublicApiHeaders/) as unknown },
    });
    const origin = config.Origins.find((o) => o.Id === behavior?.['TargetOriginId']);
    expect(JSON.stringify(origin?.DomainName)).toContain('.execute-api.us-east-1.');
    expect(JSON.stringify(origin?.DomainName)).toContain('Cdl-dev-x-Api');
    expect(origin?.CustomOriginConfig).toMatchObject({
      OriginProtocolPolicy: 'https-only',
      OriginSSLProtocols: ['TLSv1.2'],
    });
  });

  it('caches per Cache-Control (60 s default, 5 min max), keyed on the whole query string', () => {
    edge.hasResourceProperties('AWS::CloudFront::CachePolicy', {
      CachePolicyConfig: {
        Name: 'cdl-dev-x-public-api',
        DefaultTTL: 60,
        MaxTTL: 300,
        MinTTL: 0,
        ParametersInCacheKeyAndForwardedToOrigin: {
          QueryStringsConfig: { QueryStringBehavior: 'all' },
          HeadersConfig: { HeaderBehavior: 'none' },
          CookiesConfig: { CookieBehavior: 'none' },
          EnableAcceptEncodingGzip: true,
          EnableAcceptEncodingBrotli: true,
        },
      },
    });
  });

  it('adds open CORS and the security headers at the edge, so cached responses carry them', () => {
    edge.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: {
        Name: 'cdl-dev-x-public-api',
        CorsConfig: {
          AccessControlAllowCredentials: false,
          AccessControlAllowOrigins: { Items: ['*'] },
          AccessControlAllowMethods: { Items: ['GET', 'HEAD', 'OPTIONS'] },
          AccessControlExposeHeaders: { Items: ['Server-Timing'] },
          OriginOverride: true,
        },
        SecurityHeadersConfig: Match.objectLike({
          StrictTransportSecurity: Match.objectLike({ AccessControlMaxAgeSec: 63072000 }),
          ContentTypeOptions: { Override: true },
        }),
      },
    });
  });

  it('outputs the public base URL', () => {
    edge.hasOutput('PublicApiBaseUrl', {
      Value: { 'Fn::Join': ['', Match.arrayWith(['/api/v1'])] },
    });
  });
});

describe('Edge stack: /api/v1/iiif/* behaviour (S7)', () => {
  const [, distribution] = resourcesOf(edge).find(
    ([, r]) => r.Type === 'AWS::CloudFront::Distribution',
  ) ?? ['', { Type: '' }];
  const config = distribution.Properties?.['DistributionConfig'] as {
    CacheBehaviors: Record<string, unknown>[];
  };
  const patterns = config.CacheBehaviors.map((b) => b['PathPattern']);
  const iiif = config.CacheBehaviors.find((b) => b['PathPattern'] === IIIF_PRESENTATION_PATH);
  const publicBehavior = config.CacheBehaviors.find((b) => b['PathPattern'] === PUBLIC_API_PATH);

  it('comes before /api/v1/* and uses the same Public API origin and CORS headers', () => {
    expect(IIIF_PRESENTATION_PATH).toBe('/api/v1/iiif/*');
    expect(patterns.indexOf(IIIF_PRESENTATION_PATH)).toBeGreaterThanOrEqual(0);
    expect(patterns.indexOf(IIIF_PRESENTATION_PATH)).toBeLessThan(
      patterns.indexOf(PUBLIC_API_PATH),
    );
    expect(iiif).toMatchObject({
      TargetOriginId: publicBehavior?.['TargetOriginId'],
      ViewerProtocolPolicy: 'redirect-to-https',
      AllowedMethods: ['GET', 'HEAD', 'OPTIONS'],
      CachedMethods: ['GET', 'HEAD'],
      Compress: true,
      OriginRequestPolicyId: ALL_VIEWER_EXCEPT_HOST_HEADER,
      ResponseHeadersPolicyId: publicBehavior?.['ResponseHeadersPolicyId'],
      CachePolicyId: { Ref: expect.stringMatching(/^IiifPresentationCachePolicy/) as unknown },
    });
  });

  it('hands the viewer host to the API through the forward-host function', () => {
    expect(iiif?.['FunctionAssociations']).toEqual([
      {
        EventType: 'viewer-request',
        FunctionARN: {
          'Fn::GetAtt': [expect.stringMatching(/^ForwardHostFunction/), 'FunctionARN'],
        },
      },
    ]);
    // The other Public API routes build no absolute URLs and stay as S6 left them.
    expect(publicBehavior).not.toHaveProperty('FunctionAssociations');
  });

  it('caches for 5 minutes, keyed on the forwarded host only', () => {
    edge.hasResourceProperties('AWS::CloudFront::CachePolicy', {
      CachePolicyConfig: {
        Name: 'cdl-dev-x-iiif-presentation',
        DefaultTTL: 300,
        MaxTTL: 300,
        MinTTL: 0,
        ParametersInCacheKeyAndForwardedToOrigin: {
          QueryStringsConfig: { QueryStringBehavior: 'none' },
          HeadersConfig: { HeaderBehavior: 'whitelist', Headers: ['x-forwarded-host'] },
          CookiesConfig: { CookieBehavior: 'none' },
          EnableAcceptEncodingGzip: true,
          EnableAcceptEncodingBrotli: true,
        },
      },
    });
  });

  it('outputs the IIIF Presentation base URL', () => {
    edge.hasOutput('IiifPresentationBaseUrl', {
      Value: { 'Fn::Join': ['', Match.arrayWith(['/api/v1/iiif'])] },
    });
  });
});
