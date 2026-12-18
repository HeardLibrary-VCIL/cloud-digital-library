import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import {
  ADMIN_API_PATH,
  OPENSEADRAGON_STYLE_HASH,
  SONNER_STYLE_HASHES,
  uiContentSecurityPolicy,
  UI_OAUTH_SCOPES,
} from '../lib/stacks/edge-stack.js';
import { readUiTheme } from '../lib/constructs/admin-ui-site.js';
import { resourcesOf, synthStage, type CfnResourceJson } from './helpers.js';

const ACCOUNT = '123456789012';
const dev = synthStage('dev-x');
const testStage = synthStage('test');
const edge = dev.templates.edge;
const data = dev.templates.data;

/** Managed CloudFront policies (AWS-published IDs). */
const CACHING_DISABLED = '4135ea2d-6df8-44a3-9df3-4b5a84be39ad';
const ALL_VIEWER_EXCEPT_HOST_HEADER = 'b689b0a8-53d0-40ab-baf2-68738e2966ac';

function distributionConfig(template = edge) {
  const [, distribution] = resourcesOf(template).find(
    ([, r]) => r.Type === 'AWS::CloudFront::Distribution',
  ) ?? ['', {} as CfnResourceJson];
  return distribution.Properties?.['DistributionConfig'] as {
    DefaultCacheBehavior: Record<string, unknown>;
    CacheBehaviors: Record<string, unknown>[];
    Origins: { Id: string; DomainName: unknown; CustomOriginConfig?: Record<string, unknown> }[];
  };
}

function resourcesOfType(type: string, template = edge): [string, CfnResourceJson][] {
  return resourcesOf(template).filter(([, r]) => r.Type === type);
}

function cloudFrontFunction(name: string): (uri: string) => string {
  const [, fn] = resourcesOfType('AWS::CloudFront::Function').find(
    ([, r]) => r.Properties?.['Name'] === name,
  ) ?? ['', {} as CfnResourceJson];
  // CloudFront Functions are plain JavaScript; evaluate the handler as CloudFront would.
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const load = new Function(
    `${String(fn.Properties?.['FunctionCode'])}; return handler;`,
  ) as () => (event: unknown) => { uri: string };
  const handler = load();
  return (uri) => handler({ request: { uri, headers: {} } }).uri;
}

describe('Edge stack: Admin API behaviour (S8)', () => {
  const config = distributionConfig();
  const behavior = config.CacheBehaviors.find((b) => b['PathPattern'] === ADMIN_API_PATH);

  it('routes /api/admin/* to the Admin HTTP API, uncached, with every viewer header but Host', () => {
    expect(behavior).toMatchObject({
      ViewerProtocolPolicy: 'https-only',
      AllowedMethods: ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'POST', 'DELETE'],
      CachePolicyId: CACHING_DISABLED,
      OriginRequestPolicyId: ALL_VIEWER_EXCEPT_HOST_HEADER,
      ResponseHeadersPolicyId: { Ref: expect.stringMatching(/^SecurityHeaders/) as unknown },
    });
    const origin = config.Origins.find((o) => o.Id === behavior?.['TargetOriginId']);
    expect(origin?.CustomOriginConfig).toMatchObject({ OriginProtocolPolicy: 'https-only' });
    // The API's default endpoint host, taken from the Api stack (no hard-coded id).
    expect(JSON.stringify(origin?.DomainName)).toContain('Cdl-dev-x-Api');
    expect(JSON.stringify(origin?.DomainName)).toContain('AdminApi');
  });

  it('does not compress, which would weaken the ETags that If-Match must echo', () => {
    // CloudFront turns `ETag: "3"` into `W/"3"` on responses it compresses; the API compares
    // If-Match strongly (RFC 9110), so a weakened tag would fail every write with 412.
    expect(behavior?.['Compress']).toBe(false);
  });

  it('sits next to the IIIF and Public API behaviours, with the UI as the default', () => {
    expect(config.CacheBehaviors.map((b) => b['PathPattern'])).toEqual([
      '/iiif/2/*',
      '/iiif/3/*',
      '/api/v1/iiif/*',
      '/api/v1/*',
      ADMIN_API_PATH,
      '/media/*',
    ]);
  });
});

describe('Edge stack: staff UI behaviour (S8)', () => {
  it('serves /index.html for app routes and passes files through', () => {
    const route = cloudFrontFunction('cdl-dev-x-spa-routing');
    expect(route('/')).toBe('/index.html');
    expect(route('/works/0199c5a4-7e1f-7c3a-9d2e-4b5f6a7b8c9d')).toBe('/index.html');
    expect(route('/auth/callback')).toBe('/index.html');
    expect(route('/assets/index-abc123.js')).toBe('/assets/index-abc123.js');
    expect(route('/config.json')).toBe('/config.json');
    expect(route('/third-party-licenses.txt')).toBe('/third-party-licenses.txt');
    const config = distributionConfig();
    expect(config.DefaultCacheBehavior['FunctionAssociations']).toEqual([
      {
        EventType: 'viewer-request',
        FunctionARN: {
          'Fn::GetAtt': [expect.stringMatching(/^SpaRoutingFunction/) as unknown, 'FunctionARN'],
        },
      },
    ]);
  });

  it('sends a strict Content-Security-Policy that allows only the stage Cognito domain and ingest bucket', () => {
    const cognito = `https://cdl-dev-x-${ACCOUNT}.auth.us-east-1.amazoncognito.com`;
    const ingest = `https://cdl-dev-x-ingest-${ACCOUNT}.s3.us-east-1.amazonaws.com`;
    const csp = uiContentSecurityPolicy(cognito, ingest);
    edge.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: {
        Name: 'cdl-dev-x-ui-security-headers',
        SecurityHeadersConfig: Match.objectLike({
          ContentSecurityPolicy: { ContentSecurityPolicy: csp, Override: true },
          StrictTransportSecurity: Match.objectLike({ AccessControlMaxAgeSec: 63_072_000 }),
          FrameOptions: { FrameOption: 'DENY', Override: true },
        }),
      },
    });
    const directives: Record<string, string> = Object.fromEntries(
      csp.split('; ').map((d): [string, string] => {
        const [name = '', ...values] = d.split(' ');
        return [name, values.join(' ')];
      }),
    );
    expect(directives).toMatchObject({
      'default-src': "'self'",
      'script-src': "'self'",
      'style-src': `'self' '${OPENSEADRAGON_STYLE_HASH}' ${SONNER_STYLE_HASHES.map((h) => `'${h}'`).join(' ')}`,
      'connect-src': `'self' ${cognito} ${ingest}`,
      // Streams and captions are same-origin (/media/*); hls.js plays MediaSource blob: URLs.
      'media-src': "'self' blob:",
      'frame-ancestors': "'none'",
      'object-src': "'none'",
    });
    expect(csp).not.toContain('unsafe');
  });

  it('allows exactly the style element the installed OpenSeadragon injects', () => {
    const source = readFileSync(
      createRequire(import.meta.url).resolve('openseadragon', {
        paths: [`${import.meta.dirname}/../../packages/admin-ui`],
      }),
      'utf8',
    );
    const injected = /style\.textContent\s*=\s*((?:\s*'[^']*'\s*\+?)+);/.exec(source)?.[1];
    expect(injected).toBeDefined();
    const css = [...(injected ?? '').matchAll(/'([^']*)'/g)].map((m) => m[1]).join('');
    expect(css).toContain('.openseadragon-canvas:focus');
    expect(`sha256-${createHash('sha256').update(css).digest('base64')}`).toBe(
      OPENSEADRAGON_STYLE_HASH,
    );
  });

  it('allows exactly the style element the installed sonner injects, empty and filled', () => {
    // The browser bundle takes sonner's ES module build.
    const entry = createRequire(import.meta.url).resolve('sonner', {
      paths: [`${import.meta.dirname}/../../packages/admin-ui`],
    });
    const source = readFileSync(join(dirname(entry), 'index.mjs'), 'utf8');
    const literals = [...source.matchAll(/__insertCSS\(("(?:[^"\\]|\\.)*")\)/g)].map(
      (m) => JSON.parse(m[1] ?? '""') as string,
    );
    expect(literals).toHaveLength(1);
    const css = literals[0] ?? '';
    expect(css).toContain('[data-sonner-toaster]');
    const hash = (text: string) => `sha256-${createHash('sha256').update(text).digest('base64')}`;
    expect([hash(''), hash(css)]).toEqual([...SONNER_STYLE_HASHES]);
  });

  it('needs no hash for Base UI: the UI turns its inline styles off and ships the rule', () => {
    const ui = `${import.meta.dirname}/../../packages/admin-ui/src`;
    expect(readFileSync(`${ui}/app/App.tsx`, 'utf8')).toContain(
      '<CSPProvider disableStyleElements>',
    );
    expect(readFileSync(`${ui}/styles/base.css`, 'utf8')).toContain('.base-ui-disable-scrollbar');
  });
});

describe('Edge stack: sign-in settings of the UI client (S8)', () => {
  const [, oauth] = resourcesOfType('Custom::UserPoolClientOAuth')[0] ?? [];
  const props = oauth?.Properties ?? {};

  it('enables the code flow with the distribution callback (and localhost on dev stages)', () => {
    const callbacks = JSON.stringify(props['CallbackURLs']);
    expect(callbacks).toContain('/auth/callback');
    expect(callbacks).toMatch(/"Fn::GetAtt":\["Distribution[0-9A-F]+","DomainName"\]/);
    expect(props['CallbackURLs']).toContainEqual('http://localhost:5173/auth/callback');
    expect(props['LogoutURLs']).toContainEqual('http://localhost:5173/signed-out');
    expect(props['Scopes']).toEqual(UI_OAUTH_SCOPES);
    expect(props['ClientFingerprint']).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(props['ClientId'])).toContain('Cdl-dev-x-Data');

    const [, other] =
      resourcesOfType('Custom::UserPoolClientOAuth', testStage.templates.edge)[0] ?? [];
    expect(JSON.stringify(other?.Properties?.['CallbackURLs'])).not.toContain('localhost');
  });

  it('may only describe and update clients of the stage pool', () => {
    edge.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          {
            Sid: 'ConfigureAdminUiClient',
            Effect: 'Allow',
            Action: ['cognito-idp:DescribeUserPoolClient', 'cognito-idp:UpdateUserPoolClient'],
            Resource: {
              'Fn::GetStackOutput': Match.objectLike({ StackName: 'Cdl-dev-x-Data' }),
            },
          },
        ]),
      },
    });
    edge.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'cdl-dev-x-user-pool-client-oauth',
      Runtime: 'nodejs24.x',
      Architectures: ['arm64'],
    });
  });

  it('re-applies after the Data stack changes the client definition', () => {
    const other = synthStage('dev-x', { owner: 'someone-else' });
    const [, again] = resourcesOfType('Custom::UserPoolClientOAuth', other.templates.edge)[0] ?? [];
    // Same client definition (tags are not part of it): same fingerprint.
    expect(again?.Properties?.['ClientFingerprint']).toBe(props['ClientFingerprint']);
    const [, demo] =
      resourcesOfType('Custom::UserPoolClientOAuth', synthStage('demo').templates.edge)[0] ?? [];
    // demo's client has no ADMIN_USER_PASSWORD_AUTH: a different definition.
    expect(demo?.Properties?.['ClientFingerprint']).not.toBe(props['ClientFingerprint']);
  });
});

describe('Edge stack: UI deployment (S8)', () => {
  const deployments = resourcesOfType('Custom::CDKBucketDeployment');
  const byId = Object.fromEntries(
    deployments.map(([id, r]) => [id.replace(/[A-F0-9]{8}$/, ''), r]),
  );
  const assets = Object.entries(byId).find(([id]) => id.includes('Assets'))?.[1];
  const root = Object.entries(byId).find(([id]) => id.includes('Root'))?.[1];

  it('deploys hashed assets immutable and the root files revalidated, then invalidates', () => {
    expect(deployments).toHaveLength(2);
    expect(assets?.Properties).toMatchObject({
      Include: ['assets/*'],
      Exclude: ['*'],
      Prune: true,
      SystemMetadata: { 'cache-control': 'public, max-age=31536000, immutable' },
    });
    expect(assets?.Properties).not.toHaveProperty('DistributionId');
    expect(root?.Properties).toMatchObject({
      Exclude: ['assets/*'],
      Prune: true,
      SystemMetadata: { 'cache-control': 'no-cache' },
      DistributionPaths: ['/*'],
      DistributionId: { Ref: expect.stringMatching(/^Distribution/) as unknown },
    });
    const rootId = deployments.find(([, r]) => r === root)?.[0] ?? '';
    const assetsId = deployments.find(([, r]) => r === assets)?.[0] ?? '';
    expect(JSON.stringify(edge.toJSON())).toContain(assetsId);
    expect([root?.DependsOn].flat().join(' ')).toContain(assetsId.replace(/CustomResource.*$/, ''));
    expect(rootId).not.toBe('');
  });

  it('writes config.json with the stage pool, client and Cognito domain', () => {
    const markers = JSON.stringify(root?.Properties?.['SourceMarkers']);
    expect(JSON.stringify(root?.Properties?.['SourceObjectKeys'])).toBeDefined();
    expect(markers).toContain('Cdl-dev-x-Data');
    const sources = JSON.stringify(edge.toJSON());
    expect(sources).toContain(`cdl-dev-x-${ACCOUNT}.auth.us-east-1.amazoncognito.com`);
  });

  it('runs the deployment with its own role and log group, never creating log groups', () => {
    edge.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: '/cdl-dev-x/custom-resource/ui-deployment',
      RetentionInDays: 14,
    });
    const role = resourcesOfType('AWS::IAM::Role').find(([, r]) =>
      String(r.Properties?.['Description']).startsWith('Deploys the staff UI'),
    )?.[1];
    expect(role?.Properties).not.toHaveProperty('ManagedPolicyArns');
    expect(JSON.stringify(edge.toJSON())).not.toContain('logs:CreateLogGroup');
  });

  it('exports the UI URL and the Cognito domain', () => {
    edge.hasOutput('AdminUiUrl', {});
    edge.hasOutput('CognitoDomainUrl', {
      Value: `https://cdl-dev-x-${ACCOUNT}.auth.us-east-1.amazoncognito.com`,
    });
  });
});

describe('Data stack: managed login (S8)', () => {
  it('hosts managed login v2 on the stage Cognito domain with default branding', () => {
    data.hasResourceProperties('AWS::Cognito::UserPoolDomain', {
      Domain: `cdl-dev-x-${ACCOUNT}`,
      ManagedLoginVersion: 2,
    });
    data.hasResourceProperties('AWS::Cognito::ManagedLoginBranding', {
      UseCognitoProvidedValues: true,
      ClientId: { Ref: Match.stringLikeRegexp('AdminUiClient') },
    });
  });

  it('leaves the client OAuth settings to the Edge stack', () => {
    data.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      AllowedOAuthFlowsUserPoolClient: false,
    });
  });
});

describe('Edge stack: per-deployment branding', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cdl-theme-'));

  it('deploys infra/ui-theme.json as /theme.json when the deployment has one', () => {
    const file = join(dir, 'ui-theme.json');
    writeFileSync(file, JSON.stringify({ name: 'CU Boulder Libraries', shortName: 'CU' }));
    expect(readUiTheme(file)).toEqual({ name: 'CU Boulder Libraries', shortName: 'CU' });
    expect(readUiTheme(join(dir, 'missing.json'))).toBeUndefined();
  });

  it('refuses a theme file that is not a JSON object', () => {
    const file = join(dir, 'list.json');
    writeFileSync(file, '[]');
    expect(() => readUiTheme(file)).toThrow(/must be a JSON object/);
  });
});
