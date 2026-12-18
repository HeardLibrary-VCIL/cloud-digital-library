import { Match, type Template } from 'aws-cdk-lib/assertions';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  PUBLIC_SITE_OPENSEADRAGON_STYLE_HASH,
  PUBLIC_SITE_SONNER_STYLE_HASHES,
  publicSiteContentSecurityPolicy,
  readPublicSiteConfig,
} from '../lib/stacks/public-site-stack.js';
import { DEPLOYED_API, resourcesOf, synthStage, type CfnResourceJson } from './helpers.js';

const ACCOUNT = '123456789012';
const SITE_DIR = `${import.meta.dirname}/../../packages/public-ui`;

const demo = synthStage('demo');
const dev = synthStage('dev-x', {
  publicSiteApi: { override: 'https://api.example.org/api/v1/' },
});
// eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- asserted in the first test
const site: Template = dev.templates.publicSite!;

function resourcesOfType(type: string, template = site): [string, CfnResourceJson][] {
  return resourcesOf(template).filter(([, r]) => r.Type === type);
}

function distributionConfig(template = site) {
  const [[, distribution] = ['', {} as CfnResourceJson]] = resourcesOfType(
    'AWS::CloudFront::Distribution',
    template,
  );
  return distribution.Properties?.['DistributionConfig'] as {
    DefaultCacheBehavior: Record<string, unknown>;
    CacheBehaviors?: unknown[];
    CustomErrorResponses: unknown[];
    [key: string]: unknown;
  };
}

describe('which stages get a public site', () => {
  const none = { values: {}, where: 'cdl.local.json: stages.test.publicSite' };
  function publicSiteFile(stages: Record<string, unknown>): string {
    const file = join(mkdtempSync(join(tmpdir(), 'cdl-public-site-')), 'public-site.json');
    writeFileSync(file, JSON.stringify({ stages }));
    return file;
  }

  it('adds Cdl-<stage>-PublicSite for the stages in infra/public-site.json, on their deployed API', () => {
    expect(demo.stacks.publicSite?.stackName).toBe('Cdl-demo-PublicSite');
    expect(synthStage('test').stacks.publicSite).toBeUndefined();
    expect(synthStage('dev-x').stacks.publicSite).toBeUndefined();
    expect(readPublicSiteConfig({ name: 'demo' }, { deployed: `${DEPLOYED_API}/` })).toEqual({
      apiBaseUrl: DEPLOYED_API,
      site: expect.objectContaining({ tagline: 'Digital collections' }) as unknown,
      // The IIIF image of the file set in infra/public-site.json, on the API's host.
      previewImage:
        'https://d111111abcdef8.cloudfront.net/iiif/3/01a12249-063a-7709-8777-93e01a4c9442/full/1200,/0/default.jpg',
    });
    // A deployed Edge stack alone gives an unlisted stage no site.
    expect(readPublicSiteConfig({ name: 'dev-x' }, { deployed: DEPLOYED_API })).toBeUndefined();
  });

  it('takes the API from the publicSiteApiBaseUrl context value, without a trailing slash', () => {
    expect(dev.stacks.publicSite?.stackName).toBe('Cdl-dev-x-PublicSite');
    expect(
      readPublicSiteConfig({ name: 'dev-x' }, { override: 'https://api.example.org/api/v1/' }),
    ).toEqual({
      apiBaseUrl: 'https://api.example.org/api/v1',
      site: undefined,
      previewImage: undefined,
    });
  });

  it('refuses an API that is not https, and a preview file set that is not an id', () => {
    const file = publicSiteFile({ test: { apiBaseUrl: 'http://x/api/v1' } });
    expect(() => readPublicSiteConfig({ name: 'test' }, {}, file, none)).toThrow(/https/);
    expect(() => readPublicSiteConfig({ name: 'test' }, { override: 'ftp://x' }, file)).toThrow(
      /https/,
    );
    const deployed = { deployed: 'http://x/api/v1' };
    expect(() =>
      readPublicSiteConfig({ name: 'test' }, deployed, publicSiteFile({ test: {} }), none),
    ).toThrow('deployedApiBaseUrl: must be an https:// URL');
    const preview = publicSiteFile({ test: { previewFileSetId: '../x' } });
    expect(() =>
      readPublicSiteConfig({ name: 'test' }, { deployed: DEPLOYED_API }, preview, none),
    ).toThrow('stages.test.previewFileSetId: a file set id');
    expect(readPublicSiteConfig({ name: 'demo' }, {}, file, none)).toBeUndefined();
  });

  it('prefers an explicit API (context, cdl.local.json, infra/public-site.json) to the deployed one', () => {
    const file = publicSiteFile({
      test: {
        apiBaseUrl: 'https://committed.example.org/api/v1',
        previewFileSetId: '01a12249-063a-7709-8777-93e01a4c9442',
      },
    });
    const deployed = { deployed: DEPLOYED_API };
    const local = {
      values: { apiBaseUrl: 'https://local.example.org/api/v1/', previewImage: 'http://x' },
      where: 'cdl.local.json: stages.test.publicSite',
    };
    expect(() => readPublicSiteConfig({ name: 'test' }, deployed, file, local)).toThrow(
      'cdl.local.json: stages.test.publicSite.previewImage: must be an https:// URL',
    );
    const api = { ...local, values: { apiBaseUrl: local.values.apiBaseUrl } };
    expect(readPublicSiteConfig({ name: 'test' }, deployed, file, api)).toMatchObject({
      apiBaseUrl: 'https://local.example.org/api/v1',
      previewImage: expect.stringMatching(/^https:\/\/local\.example\.org\/iiif\/3\//) as unknown,
    });
    expect(readPublicSiteConfig({ name: 'test' }, deployed, file, none)).toMatchObject({
      apiBaseUrl: 'https://committed.example.org/api/v1',
    });
    const override = { ...deployed, override: 'https://context.example.org/api/v1' };
    expect(readPublicSiteConfig({ name: 'test' }, override, file, api)).toMatchObject({
      apiBaseUrl: 'https://context.example.org/api/v1',
    });
    // A preview image URL wins over the file set; a stage only in cdl.local.json gets a site too.
    const image = {
      ...api,
      values: { ...api.values, previewImage: 'https://img.example.org/a.jpg' },
    };
    expect(readPublicSiteConfig({ name: 'test' }, deployed, file, image)?.previewImage).toBe(
      'https://img.example.org/a.jpg',
    );
    expect(readPublicSiteConfig({ name: 'dev-x' }, {}, file, api)).toMatchObject({
      apiBaseUrl: 'https://local.example.org/api/v1',
    });
  });

  it('leaves out the site of a listed stage with no Public API yet, with a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(readPublicSiteConfig({ name: 'demo' }, {}, undefined, none)).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Cdl-demo-Edge'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('stages.demo.publicSite.apiBaseUrl'));
    warn.mockRestore();
  });

  it('fails instead when the PublicSite stack was asked for (requirePublicSite)', () => {
    const required = { required: true };
    expect(() => readPublicSiteConfig({ name: 'demo' }, required, undefined, none)).toThrow(
      /no Public API yet: npm run deploy takes it from Cdl-demo-Edge/,
    );
    expect(() => readPublicSiteConfig({ name: 'dev-x' }, required, undefined, none)).toThrow(
      'cdl: stage dev-x has no public site',
    );
  });

  it('references no other stack: no imports, outputs or dependencies', () => {
    const stack = dev.stacks.publicSite;
    expect(stack?.dependencies).toEqual([]);
    const json = JSON.stringify(site.toJSON());
    expect(json).not.toContain('Fn::ImportValue');
    expect(json).not.toContain('Fn::GetStackOutput');
    expect(json).not.toMatch(/Cdl-dev-x-(Foundation|Data|Ingest|Api|Edge|Ops)/);
    for (const other of [dev.stacks.data, dev.stacks.api, dev.stacks.edge]) {
      expect(other.dependencies).not.toContain(stack);
    }
  });
});

describe('PublicSite stack: bucket and distribution', () => {
  it('keeps the build in a private, encrypted, TLS-only stage bucket', () => {
    site.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: `cdl-dev-x-public-site-${ACCOUNT}`,
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
    });
    site.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
          Match.objectLike({
            Effect: 'Allow',
            Principal: { Service: 'cloudfront.amazonaws.com' },
            Action: 's3:GetObject',
          }),
        ]),
      },
    });
    expect(resourcesOfType('AWS::S3::Bucket', demo.templates.publicSite)[0]?.[1]).toMatchObject({
      DeletionPolicy: 'Retain',
    });
  });

  it('serves the bucket through OAC on HTTP/2 and 3, GET and HEAD only, compressed', () => {
    const config = distributionConfig();
    expect(config).toMatchObject({
      DefaultRootObject: 'index.html',
      HttpVersion: 'http2and3',
      IPV6Enabled: true,
      PriceClass: 'PriceClass_100',
    });
    expect(config.CacheBehaviors).toBeUndefined();
    expect(config.DefaultCacheBehavior).toMatchObject({
      ViewerProtocolPolicy: 'redirect-to-https',
      AllowedMethods: ['GET', 'HEAD'],
      // CachingOptimized: honours the objects' Cache-Control.
      CachePolicyId: '658327ea-f89d-4fab-a63d-7e88639e58f6',
      Compress: true,
    });
    site.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
  });

  it('serves /index.html for site routes and passes files through', () => {
    const [, fn] = resourcesOfType('AWS::CloudFront::Function').find(
      ([, r]) => r.Properties?.['Name'] === 'cdl-dev-x-public-site-routing',
    ) ?? ['', {} as CfnResourceJson];
    // CloudFront Functions are plain JavaScript; evaluate the handler as CloudFront would.
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const load = new Function(
      `${String(fn.Properties?.['FunctionCode'])}; return handler;`,
    ) as () => (event: unknown) => { uri: string };
    const handler = load();
    const route = (uri: string) => handler({ request: { uri, headers: {} } }).uri;
    expect(route('/')).toBe('/index.html');
    expect(route('/search')).toBe('/index.html');
    expect(route('/works/0199c5a4-7e1f-7c3a-9d2e-4b5f6a7b8c9d')).toBe('/index.html');
    expect(route('/collections/colorado-photochroms')).toBe('/index.html');
    expect(route('/assets/index-abc123.js')).toBe('/assets/index-abc123.js');
    expect(route('/config.json')).toBe('/config.json');
    expect(route('/robots.txt')).toBe('/robots.txt');
    expect(distributionConfig().DefaultCacheBehavior['FunctionAssociations']).toEqual([
      {
        EventType: 'viewer-request',
        FunctionARN: {
          'Fn::GetAtt': [expect.stringMatching(/^RoutingFunction/) as unknown, 'FunctionARN'],
        },
      },
    ]);
  });

  it('answers a missing file with the site (its "not found" page) and a real 404', () => {
    expect(distributionConfig().CustomErrorResponses).toEqual([
      {
        ErrorCode: 403,
        ResponseCode: 404,
        ResponsePagePath: '/index.html',
        ErrorCachingMinTTL: 10,
      },
      {
        ErrorCode: 404,
        ResponseCode: 404,
        ResponsePagePath: '/index.html',
        ErrorCachingMinTTL: 10,
      },
    ]);
  });

  it('outputs the site URL and the API it calls', () => {
    site.hasOutput('PublicSiteUrl', {
      Value: {
        'Fn::Join': ['', ['https://', { 'Fn::GetAtt': [Match.anyValue(), 'DomainName'] }, '/']],
      },
    });
    site.hasOutput('PublicSiteApiBaseUrl', { Value: 'https://api.example.org/api/v1' });
  });
});

describe('PublicSite stack: Content-Security-Policy', () => {
  const csp = publicSiteContentSecurityPolicy('https://api.example.org');
  const directives: Record<string, string> = Object.fromEntries(
    csp.split('; ').map((d): [string, string] => {
      const [name = '', ...values] = d.split(' ');
      return [name, values.join(' ')];
    }),
  );

  it('sends the CSP built from the API origin, with HSTS, nosniff and DENY framing', () => {
    site.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: {
        Name: 'cdl-dev-x-public-site-headers',
        SecurityHeadersConfig: Match.objectLike({
          ContentSecurityPolicy: { ContentSecurityPolicy: csp, Override: true },
          StrictTransportSecurity: Match.objectLike({ AccessControlMaxAgeSec: 63_072_000 }),
          ContentTypeOptions: { Override: true },
          FrameOptions: { FrameOption: 'DENY', Override: true },
        }),
      },
    });
    expect(
      JSON.stringify(demo.templates.publicSite?.toJSON()).includes(
        JSON.stringify(publicSiteContentSecurityPolicy('https://d111111abcdef8.cloudfront.net')),
      ),
    ).toBe(true);
  });

  it("allows the API's origin for data, images and media, and nothing inline but two libraries' styles", () => {
    expect(directives).toEqual({
      'default-src': "'self'",
      'script-src': "'self'",
      'style-src': `'self' '${PUBLIC_SITE_OPENSEADRAGON_STYLE_HASH}' ${PUBLIC_SITE_SONNER_STYLE_HASHES.map((h) => `'${h}'`).join(' ')}`,
      'img-src': "'self' data: blob: https://api.example.org",
      'connect-src': "'self' https://api.example.org",
      'media-src': "'self' blob: https://api.example.org",
      'font-src': "'self'",
      'worker-src': "'self' blob:",
      'object-src': "'none'",
      'base-uri': "'self'",
      'form-action': "'self'",
      'frame-ancestors': "'none'",
      'upgrade-insecure-requests': '',
    });
    expect(csp).not.toContain('unsafe');
  });

  it("allows exactly the style element the site's OpenSeadragon injects", () => {
    const source = readFileSync(
      createRequire(import.meta.url).resolve('openseadragon', { paths: [SITE_DIR] }),
      'utf8',
    );
    const injected = /style\.textContent\s*=\s*((?:\s*'[^']*'\s*\+?)+);/.exec(source)?.[1];
    expect(injected).toBeDefined();
    const css = [...(injected ?? '').matchAll(/'([^']*)'/g)].map((m) => m[1]).join('');
    expect(css).toContain('.openseadragon-canvas:focus');
    expect(`sha256-${createHash('sha256').update(css).digest('base64')}`).toBe(
      PUBLIC_SITE_OPENSEADRAGON_STYLE_HASH,
    );
  });

  it("allows exactly the style element the site's sonner injects, empty and filled", () => {
    const entry = createRequire(import.meta.url).resolve('sonner', { paths: [SITE_DIR] });
    const source = readFileSync(join(dirname(entry), 'index.mjs'), 'utf8');
    const literals = [...source.matchAll(/__insertCSS\(("(?:[^"\\]|\\.)*")\)/g)].map(
      (m) => JSON.parse(m[1] ?? '""') as string,
    );
    expect(literals).toHaveLength(1);
    const css = literals[0] ?? '';
    expect(css).toContain('[data-sonner-toaster]');
    const hash = (text: string) => `sha256-${createHash('sha256').update(text).digest('base64')}`;
    expect([hash(''), hash(css)]).toEqual([...PUBLIC_SITE_SONNER_STYLE_HASHES]);
  });

  it('needs no hash for Base UI: the site turns its inline styles off', () => {
    expect(readFileSync(`${SITE_DIR}/src/app/App.tsx`, 'utf8')).toContain(
      '<CSPProvider disableStyleElements>',
    );
  });
});

describe('PublicSite stack: deployment of the files', () => {
  const deployments = resourcesOfType('Custom::CDKBucketDeployment');
  const assets = deployments.find(([id]) => id.includes('Assets'))?.[1];
  const root = deployments.find(([id]) => id.includes('Root'))?.[1];

  it('keeps old hashed assets, prunes stale root files, revalidates them and invalidates', () => {
    expect(deployments).toHaveLength(2);
    expect(assets?.Properties).toMatchObject({
      Include: ['assets/*'],
      Exclude: ['*'],
      Prune: false,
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
    // The build, then config.json, site.json and theme.json.
    expect(root?.Properties?.['SourceObjectKeys']).toHaveLength(4);
    expect(root?.DependsOn).toEqual(
      expect.arrayContaining([expect.stringMatching(/Assets/) as unknown]),
    );
  });

  it('logs to its own log group with the stage retention', () => {
    site.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: '/cdl-dev-x/custom-resource/public-site-deployment',
      RetentionInDays: 14,
    });
  });
});
