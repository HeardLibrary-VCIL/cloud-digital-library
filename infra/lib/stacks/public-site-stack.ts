import { CfnOutput, Duration, Stack, Validations, type StackProps } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import type * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import type { Construct } from 'constructs';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdlBucket } from '../constructs/cdl-bucket.js';
import { PublicSiteFiles } from '../constructs/public-site-files.js';
import { localPublicSite } from '../deployment-target.js';
import { resourceName, type StageConfig } from '../stages.js';

/**
 * Which stages have a public site, and the Public API each one calls: `infra/public-site.json`,
 * `{ "stages": { "<stage>": { "site"?, "previewFileSetId"?, "apiBaseUrl"?, "previewImage"? } } }`.
 * `site` is a path to the deployment's `site.json`, relative to the file.
 *
 * The API is normally the stage's own: `npm run deploy` reads the deployed Edge stack's output
 * `PublicApiBaseUrl` and passes it as the `deployedApiBaseUrl` context value (ADR 0038), a plain
 * string, so the stack still references no other stack. An explicit API wins over it, for a site
 * pointed at an API in another account or outside this app: the `publicSiteApiBaseUrl` context
 * value (`-c publicSiteApiBaseUrl=https://<host>/api/v1`, which also gives an unlisted stage a
 * site), else `stages.<stage>.publicSite.apiBaseUrl` in the gitignored `cdl.local.json`, else
 * `apiBaseUrl` here. The link-preview image is the IIIF image of `previewFileSetId` at 1200 px
 * on the API's host, unless a `previewImage` URL (same places) says otherwise. A listed stage
 * without an API anywhere gets no public site, with a warning.
 */
export const PUBLIC_SITE_FILE = fileURLToPath(new URL('../../public-site.json', import.meta.url));

export interface PublicSiteConfig {
  /** The Public API the site calls, e.g. `https://<host>/api/v1` (its `config.json`). */
  readonly apiBaseUrl: string;
  /** The deployment's `site.json` content; `{}` (the site's defaults) without one. */
  readonly site?: Record<string, unknown> | undefined;
  /** Absolute `https:` image URL of the site-wide link-preview card (`og:image`). */
  readonly previewImage?: string | undefined;
}

/** Where a stage's Public API can come from, besides the files (see `PUBLIC_SITE_FILE`). */
export interface PublicSiteApi {
  /** The `publicSiteApiBaseUrl` context value: an explicit API, which wins over everything. */
  readonly override?: string | undefined;
  /** The `deployedApiBaseUrl` context value: the stage's Edge output, used when nothing else is set. */
  readonly deployed?: string | undefined;
  /** The `requirePublicSite` context value: throw instead of leaving the stack out. */
  readonly required?: boolean | undefined;
}

/** The link-preview image of a file set: its IIIF image, 1200 px wide, on the API's host. */
export function previewImageOf(apiBaseUrl: string, fileSetId: string): string {
  return `${new URL(apiBaseUrl).origin}/iiif/3/${fileSetId}/full/1200,/0/default.jpg`;
}

function httpsUrl(value: unknown, what: string): string {
  if (typeof value !== 'string' || !/^https:\/\/[^\s/]+(\/\S*)?$/.test(value)) {
    throw new Error(`${what}: must be an https:// URL`);
  }
  return value.replace(/\/+$/, '');
}

function jsonObject(file: string): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${file}: must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

/** The stage's public site, or `undefined` when it has none (the stack is then not added). */
export function readPublicSiteConfig(
  stage: Pick<StageConfig, 'name'>,
  api: PublicSiteApi = {},
  file = PUBLIC_SITE_FILE,
  local = localPublicSite(stage.name),
): PublicSiteConfig | undefined {
  const stages: unknown = existsSync(file) ? (jsonObject(file)['stages'] ?? {}) : {};
  if (typeof stages !== 'object' || stages === null || Array.isArray(stages)) {
    throw new Error(`${file}: "stages" must be an object`);
  }
  const entry = (stages as Record<string, unknown>)[stage.name];
  const hasLocal = Object.keys(local.values).length > 0;
  if (entry === undefined && !hasLocal && api.override === undefined) {
    if (api.required === true) {
      throw new Error(
        `cdl: stage ${stage.name} has no public site: list it in ${file} or pass ` +
          '-c publicSiteApiBaseUrl=https://<host>/api/v1.',
      );
    }
    return undefined;
  }
  if (entry !== undefined && (typeof entry !== 'object' || entry === null)) {
    throw new Error(`${file}: stages.${stage.name} must be an object`);
  }
  const values = (entry ?? {}) as Record<string, unknown>;
  const where = `${file}: stages.${stage.name}`;
  const site = values['site'];
  if (site !== undefined && typeof site !== 'string') throw new Error(`${where}.site: a path`);
  const fileSetId = values['previewFileSetId'];
  if (
    fileSetId !== undefined &&
    (typeof fileSetId !== 'string' || !/^[0-9a-f-]{36}$/.test(fileSetId))
  ) {
    throw new Error(`${where}.previewFileSetId: a file set id`);
  }
  // The local config's URLs win over the committed file's.
  const url = (key: string) =>
    local.values[key] !== undefined
      ? { value: local.values[key], what: `${local.where}.${key}` }
      : { value: values[key], what: `${where}.${key}` };
  const configured = url('apiBaseUrl');
  const chosen =
    api.override !== undefined
      ? { value: api.override, what: 'publicSiteApiBaseUrl' }
      : configured.value !== undefined
        ? configured
        : { value: api.deployed, what: 'deployedApiBaseUrl' };
  if (chosen.value === undefined) {
    const edge = `Cdl-${stage.name}-Edge`;
    const message =
      `cdl: stage ${stage.name} has a public site but no Public API yet: npm run deploy takes ` +
      `it from ${edge} (output PublicApiBaseUrl) once that stack is deployed; for another API, ` +
      `set stages.${stage.name}.publicSite.apiBaseUrl in cdl.local.json or pass ` +
      '-c publicSiteApiBaseUrl=https://<host>/api/v1.';
    if (api.required === true) throw new Error(message);
    console.warn(`${message} Leaving out its PublicSite stack.`);
    return undefined;
  }
  const apiBaseUrl = httpsUrl(chosen.value, chosen.what);
  const preview = url('previewImage');
  return {
    apiBaseUrl,
    site: site !== undefined ? jsonObject(resolve(dirname(file), site)) : undefined,
    previewImage:
      preview.value !== undefined
        ? httpsUrl(preview.value, preview.what)
        : fileSetId !== undefined
          ? previewImageOf(apiBaseUrl, fileSetId)
          : undefined,
  };
}

/**
 * SHA-256 of the one `<style>` element OpenSeadragon (the work page's deep-zoom viewer)
 * injects. The site's own copy of the value: `test/public-site-stack.test.ts` recomputes it from
 * the OpenSeadragon that `packages/public-ui` installs, so an upgrade that changes it fails
 * `verify`.
 */
export const PUBLIC_SITE_OPENSEADRAGON_STYLE_HASH =
  'sha256-9xTiqzfwFaL2SGb1rmr8gysEwVVjIvqWAgmZgqFqpEE=';

/** SHA-256 of sonner's injected `<style>`, empty and filled (recomputed by the same test). */
export const PUBLIC_SITE_SONNER_STYLE_HASHES = [
  'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
  'sha256-StEaX+se6YS7pqjzrzMIA0KaX9zF/8zAhvQXZAe5epY=',
] as const;

/**
 * Content-Security-Policy of the public site (ADR 0031): scripts, styles and fonts from the
 * site's own origin; the Public API's origin for its answers, IIIF manifests, `info.json`,
 * image tiles and media (`/media/*`, ADR 0032: streams, captions; hls.js plays them from
 * `blob:` MediaSource URLs), over CORS. No inline scripts or styles (except OpenSeadragon's and sonner's, by
 * hash), no eval, no framing.
 */
export function publicSiteContentSecurityPolicy(apiOrigin: string): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    `style-src 'self' ${[PUBLIC_SITE_OPENSEADRAGON_STYLE_HASH, ...PUBLIC_SITE_SONNER_STYLE_HASHES]
      .map((hash) => `'${hash}'`)
      .join(' ')}`,
    `img-src 'self' data: blob: ${apiOrigin}`,
    `connect-src 'self' ${apiOrigin}`,
    `media-src 'self' blob: ${apiOrigin}`,
    "font-src 'self'",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    'upgrade-insecure-requests',
  ].join('; ');
}

/**
 * Viewer-request CloudFront Function: the single-page app owns every path without a file
 * extension (`/works/<id>`, `/collections/<slug>`), so those are served `/index.html`; files
 * (`/assets/x.js`, `/config.json`, `/robots.txt`) pass through.
 */
export const PUBLIC_SITE_ROUTING_CODE = `function handler(event) {
  var request = event.request;
  var last = request.uri.substring(request.uri.lastIndexOf('/') + 1);
  if (last.indexOf('.') === -1) request.uri = '/index.html';
  return request;
}`;

export interface PublicSiteStackProps extends StackProps {
  readonly stage: StageConfig;
  readonly config: PublicSiteConfig;
  /** The deployment's `theme.json` (the staff UI's `infra/ui-theme.json`); `{}` without one. */
  readonly theme?: Record<string, unknown> | undefined;
  /** Defaults to the `packages/public-ui` build; tests pass a fixture. */
  readonly source?: s3deploy.ISource;
}

/**
 * The public site (ADR 0031): a bucket with the `packages/public-ui` build, a CloudFront
 * distribution with SPA routing and the site's CSP. Its only input is the Public API's URL, as a
 * plain string: it uses no construct or export of another stack, nothing depends on it, and
 * destroying it removes the site and nothing else.
 */
export class PublicSiteStack extends Stack {
  readonly bucket: CdlBucket;
  readonly distribution: cloudfront.Distribution;
  readonly url: string;

  constructor(scope: Construct, id: string, props: PublicSiteStackProps) {
    super(scope, id, props);
    const { stage, config } = props;
    const apiOrigin = new URL(config.apiBaseUrl).origin;

    this.bucket = new CdlBucket(this, 'Bucket', { stage, purpose: 'public-site' });

    const headers = new cloudfront.ResponseHeadersPolicy(this, 'SecurityHeaders', {
      responseHeadersPolicyName: resourceName(stage, 'public-site-headers'),
      comment: `CDL ${stage.name}: security headers and CSP of the public site`,
      securityHeadersBehavior: {
        contentSecurityPolicy: {
          contentSecurityPolicy: publicSiteContentSecurityPolicy(apiOrigin),
          override: true,
        },
        strictTransportSecurity: {
          accessControlMaxAge: Duration.days(730),
          includeSubdomains: true,
          override: true,
        },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        referrerPolicy: {
          referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
          override: true,
        },
      },
    });

    const routing = new cloudfront.Function(this, 'RoutingFunction', {
      functionName: resourceName(stage, 'public-site-routing'),
      comment: 'Serves /index.html for public site routes',
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(PUBLIC_SITE_ROUTING_CODE),
    });

    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: `CDL ${stage.name} public site`,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      enableIpv6: true,
      defaultRootObject: 'index.html',
      defaultBehavior: {
        // `Bucket` implements `IBucket.isWebsite?: boolean` as a `boolean | undefined` getter,
        // which exactOptionalPropertyTypes rejects; the cast is sound.
        origin: origins.S3BucketOrigin.withOriginAccessControl(this.bucket as s3.IBucket, {
          originAccessControl: new cloudfront.S3OriginAccessControl(this, 'Oac', {
            originAccessControlName: resourceName(stage, 'public-site'),
            description: `CDL ${stage.name}: CloudFront reads the public site bucket`,
          }),
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        // Per the objects' Cache-Control: a year for hashed assets, revalidate for the rest.
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: headers,
        functionAssociations: [
          { function: routing, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
        ],
        compress: true,
      },
      // A missing file (S3 answers 403 without ListBucket) gets the site's "not found" page
      // with a real 404 status; routes never reach S3 as missing files (see the function).
      errorResponses: [403, 404].map((httpStatus) => ({
        httpStatus,
        responseHttpStatus: 404,
        responsePagePath: '/index.html',
        ttl: Duration.seconds(10),
      })),
    });
    this.url = `https://${this.distribution.distributionDomainName}`;

    new PublicSiteFiles(this, 'Files', {
      stage,
      bucket: this.bucket,
      distribution: this.distribution,
      config: { apiBaseUrl: config.apiBaseUrl },
      site: config.site ?? {},
      theme: props.theme ?? {},
      ...(config.previewImage !== undefined ? { previewImage: config.previewImage } : {}),
      ...(props.source !== undefined ? { source: props.source } : {}),
    });

    Validations.of(this.bucket).acknowledge({
      id: 'AwsSolutions-S1',
      reason:
        'The bucket holds only the public site build, written by deployments and read only by ' +
        'CloudFront (OAC). The stack stays self-contained (ADR 0031), so it does not log into ' +
        "the Data stack's access-log bucket.",
    });
    const acknowledge = (ruleId: string, reason: string) => {
      Validations.of(this.distribution).acknowledge({ id: ruleId, reason });
    };
    acknowledge(
      'AwsSolutions-CFR1',
      'Public library collections are served worldwide; no geo restriction applies.',
    );
    acknowledge(
      'AwsSolutions-CFR2',
      'No WAF in sandbox stages (build plan §6.10); the site is static files, and the origin ' +
        'accepts only CloudFront-signed requests.',
    );
    acknowledge(
      'AwsSolutions-CFR3',
      'No analytics or request logs in v1 (ADR 0031); CloudFront access logging can come later.',
    );
    acknowledge(
      'AwsSolutions-CFR4',
      'Sandbox stages use the default *.cloudfront.net certificate, for which CloudFront fixes ' +
        'the security policy; a custom domain with TLSv1.2_2021 comes with production.',
    );

    new CfnOutput(this, 'PublicSiteUrl', { value: `${this.url}/` });
    new CfnOutput(this, 'PublicSiteApiBaseUrl', { value: config.apiBaseUrl });
    new CfnOutput(this, 'DistributionId', { value: this.distribution.distributionId });
    new CfnOutput(this, 'BucketName', { value: this.bucket.bucketName });
  }
}
