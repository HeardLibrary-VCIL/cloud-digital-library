import { Annotations, CfnOutput, Duration, Stack, Validations, type StackProps } from 'aws-cdk-lib';
import type * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import type * as events from 'aws-cdk-lib/aws-events';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type * as sns from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';
import { AdminUiSite, readUiTheme } from '../constructs/admin-ui-site.js';
import { CdlBucket } from '../constructs/cdl-bucket.js';
import { cognitoDomainUrl, type CdlUserPool } from '../constructs/cdl-user-pool.js';
import { IiifImageService } from '../constructs/iiif-image-service.js';
import { CacheInvalidator, PUBLIC_API_BASE_PATH } from '../constructs/outbox-events.js';
import { UserPoolClientOAuth } from '../constructs/user-pool-client-oauth.js';
import { resourceName, type StageConfig } from '../stages.js';

export interface EdgeStackProps extends StackProps {
  readonly stage: StageConfig;
  readonly derivativesBucket: CdlBucket;
  /** Streams, captions and downloads (Data stack), served at `/media/*` (ADR 0032). */
  readonly mediaBucket: CdlBucket;
  readonly accessLogsBucket: CdlBucket;
  readonly alarmTopic: sns.ITopic;
  /** The stage bus `cdl-<stage>` (Foundation stack): edits reach the invalidator through it. */
  readonly eventBus: events.EventBus;
  /** The Public HTTP API (Api stack), served at `/api/v1/*`. */
  readonly publicApi: Pick<apigwv2.IHttpApi, 'apiId'>;
  /** The Admin HTTP API (Api stack), served at `/api/admin/*` (same origin as the UI). */
  readonly adminApi: Pick<apigwv2.IHttpApi, 'apiId'>;
  /** The staff user pool: the UI signs in through its managed login (ADR 0024). */
  readonly users: CdlUserPool;
}

/** CloudFront paths of the IIIF Image API (plan §6.1); everything else goes to the UI bucket. */
export const IIIF_IMAGE_PATHS = ['/iiif/2/*', '/iiif/3/*'] as const;

/**
 * CloudFront path of the media bucket (S16, ADR 0032): HLS playlists and segments, caption
 * tracks and download copies, at their S3 keys (`media/<pairtree>/...`).
 */
export const MEDIA_PATH = '/media/*';

/** Media objects are immutable per file set (a re-ingest makes a new file set): a year. */
const MEDIA_TTL = Duration.days(365);

/** CloudFront path of the Admin API (plan §6.1); the HTTP API keeps the full path. */
export const ADMIN_API_PATH = '/api/admin/*';

/**
 * The origin presigned upload URLs point at: the stage's ingest bucket, virtual-hosted on the
 * regional S3 endpoint, as the SDK signs them.
 */
export function ingestUploadOrigin(stage: StageConfig): string {
  return `https://${CdlBucket.nameFor(stage, 'ingest')}.s3.${stage.env.region}.amazonaws.com`;
}

/** Where the UI receives the authorization code and lands after sign-out. */
export const UI_CALLBACK_PATH = '/auth/callback';
export const UI_SIGNED_OUT_PATH = '/signed-out';
/** `npm run dev -w @cdl/admin-ui` (dev stages only). */
export const UI_DEV_ORIGIN = 'http://localhost:5173';
export const UI_OAUTH_SCOPES = ['openid', 'email', 'profile'];

/** Tiles and info.json are immutable per file set: a new master is a new file set (ADR 0042). */
const IIIF_IMAGE_TTL = Duration.days(365);

/** CloudFront path of the Public API (plan §6.1; S10 adds `/oai`). */
export const PUBLIC_API_PATH = `${PUBLIC_API_BASE_PATH}/*`;

/**
 * Public API caching (plan §6.1: search 60 s): the API's own Cache-Control decides, 60 s when
 * it sends none, never more than 5 minutes.
 */
const PUBLIC_API_DEFAULT_TTL = Duration.seconds(60);
const PUBLIC_API_MAX_TTL = Duration.minutes(5);

/**
 * CloudFront path of the IIIF Presentation API (S7, ADR 0022): the Public API's manifests and
 * collections, which need the viewer's host for their absolute ids. More specific than
 * `/api/v1/*`, so it is listed first.
 */
export const IIIF_PRESENTATION_PATH = '/api/v1/iiif/*';

/** Manifests and collections: 5 minutes (plan §6.1), per the API's Cache-Control. */
const IIIF_PRESENTATION_TTL = Duration.minutes(5);

/**
 * Viewer-request CloudFront Function: hands the viewer's Host to the origin as
 * X-Forwarded-Host (overwriting any viewer-supplied value). A Function URL behind OAC must
 * receive its own Host, so this is how the IIIF Lambda learns the public base URL for
 * info.json ids without a CDK token cycle (ADR 0014).
 */
const FORWARD_HOST_CODE = `function handler(event) {
  var request = event.request;
  request.headers['x-forwarded-host'] = { value: request.headers.host.value };
  return request;
}`;

/**
 * Viewer-request CloudFront Function of the UI behaviour: the single-page app owns every path
 * without a file extension (`/works/<id>`, `/auth/callback`), so those are served
 * `/index.html`; files (`/assets/x.js`, `/config.json`) pass through. Rewriting here instead of
 * mapping S3 403/404 errors keeps real 404s of the API and IIIF behaviours intact.
 */
const SPA_ROUTING_CODE = `function handler(event) {
  var request = event.request;
  var last = request.uri.substring(request.uri.lastIndexOf('/') + 1);
  if (last.indexOf('.') === -1) request.uri = '/index.html';
  return request;
}`;

/**
 * SHA-256 of the one `<style>` element OpenSeadragon (the UI's deep-zoom viewer) injects, a
 * focus-outline rule for touch screens. Allowed by hash instead of `'unsafe-inline'`; a test
 * recomputes it from the installed OpenSeadragon, so an upgrade that changes it fails `verify`.
 */
export const OPENSEADRAGON_STYLE_HASH = 'sha256-9xTiqzfwFaL2SGb1rmr8gysEwVVjIvqWAgmZgqFqpEE=';

/**
 * SHA-256 of the `<style>` element sonner (the UI's toasts) injects when it loads: it appends
 * the element empty, then its CSS, and the CSP checks both states. Recomputed by the same test
 * from the installed sonner. Base UI's one inline style is turned off in the UI instead
 * (`<CSPProvider disableStyleElements>`), so it needs no hash.
 */
export const SONNER_STYLE_HASHES = [
  'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
  'sha256-StEaX+se6YS7pqjzrzMIA0KaX9zF/8zAhvQXZAe5epY=',
] as const;

/** Every inline style the staff UI may add, as CSP sources. */
export const UI_STYLE_HASHES = [OPENSEADRAGON_STYLE_HASH, ...SONNER_STYLE_HASHES];

/**
 * Content-Security-Policy of the staff UI: scripts, styles, fonts, images and media from the
 * UI's own origin (the Admin API, IIIF images and `/media/*` are same-origin behaviours; HLS
 * through hls.js plays from `blob:` MediaSource URLs, ADR 0032), plus the stage's Cognito
 * domain for the token and revocation endpoints and the stage's ingest bucket for presigned
 * uploads of batch files and import sheets (ADR 0028). No inline scripts or styles (except
 * OpenSeadragon's and sonner's, by hash), no eval, no framing.
 */
export function uiContentSecurityPolicy(cognitoDomain: string, uploadOrigin: string): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    `style-src 'self' ${UI_STYLE_HASHES.map((hash) => `'${hash}'`).join(' ')}`,
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "font-src 'self' data:",
    `connect-src 'self' ${cognitoDomain} ${uploadOrigin}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    `form-action 'self' ${cognitoDomain}`,
    "frame-ancestors 'none'",
    'upgrade-insecure-requests',
  ].join('; ');
}

/**
 * Per-stage edge (build plan §6.1, §6.2): one CloudFront distribution in front of the IIIF
 * image Lambda (Function URL with AWS_IAM auth, reached only through origin access control),
 * the staff UI (S3 with OAC, with a CSP), the Admin HTTP API (`/api/admin/*`, never cached),
 * the Public API (`/api/v1/*`, cached per Cache-Control, CORS open) and its IIIF manifests and
 * collections at `/api/v1/iiif/*` (same origin, forwarded host), and the media bucket at
 * `/media/*` (S3 with OAC, CORS open, ADR 0032). S11b: the CloudFront invalidator, on the stage
 * bus's edits (ADR 0042).
 */
export class EdgeStack extends Stack {
  readonly distribution: cloudfront.Distribution;
  readonly iiifImage: IiifImageService;
  readonly uiBucket: CdlBucket;
  readonly cacheInvalidator: CacheInvalidator;

  constructor(scope: Construct, id: string, props: EdgeStackProps) {
    super(scope, id, props);
    const { stage } = props;

    this.uiBucket = new CdlBucket(this, 'UiBucket', {
      stage,
      purpose: 'ui',
      serverAccessLogs: { bucket: props.accessLogsBucket, prefix: 'ui/' },
    });

    this.iiifImage = new IiifImageService(this, 'IiifImage', {
      stage,
      derivatives: props.derivativesBucket,
      alarmTopic: props.alarmTopic,
    });

    const securityHeadersBehavior: cloudfront.ResponseSecurityHeadersBehavior = {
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
    };
    const securityHeaders = new cloudfront.ResponseHeadersPolicy(this, 'SecurityHeaders', {
      responseHeadersPolicyName: resourceName(stage, 'security-headers'),
      comment: `CDL ${stage.name}: security headers on every response`,
      securityHeadersBehavior,
    });
    const cognitoDomain = cognitoDomainUrl(stage);
    const uiHeaders = new cloudfront.ResponseHeadersPolicy(this, 'UiSecurityHeaders', {
      responseHeadersPolicyName: resourceName(stage, 'ui-security-headers'),
      comment: `CDL ${stage.name}: security headers and CSP of the staff UI`,
      securityHeadersBehavior: {
        ...securityHeadersBehavior,
        contentSecurityPolicy: {
          contentSecurityPolicy: uiContentSecurityPolicy(cognitoDomain, ingestUploadOrigin(stage)),
          override: true,
        },
      },
    });

    const iiifCachePolicy = new cloudfront.CachePolicy(this, 'IiifImageCachePolicy', {
      cachePolicyName: resourceName(stage, 'iiif-image'),
      comment: `CDL ${stage.name}: IIIF Image API tiles and info.json`,
      defaultTtl: IIIF_IMAGE_TTL,
      maxTtl: IIIF_IMAGE_TTL,
      minTtl: Duration.seconds(0),
      // info.json ids embed the public host; the IIIF request is all in the path.
      headerBehavior: cloudfront.CacheHeaderBehavior.allowList('x-forwarded-host'),
      queryStringBehavior: cloudfront.CacheQueryStringBehavior.none(),
      cookieBehavior: cloudfront.CacheCookieBehavior.none(),
      enableAcceptEncodingGzip: true,
      enableAcceptEncodingBrotli: true,
    });

    const forwardHost = new cloudfront.Function(this, 'ForwardHostFunction', {
      functionName: resourceName(stage, 'forward-host'),
      comment: 'Copies the viewer Host header to X-Forwarded-Host',
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(FORWARD_HOST_CODE),
    });

    const iiifOrigin = origins.FunctionUrlOrigin.withOriginAccessControl(
      this.iiifImage.functionUrl,
      {
        originAccessControl: new cloudfront.FunctionUrlOriginAccessControl(this, 'IiifImageOac', {
          originAccessControlName: resourceName(stage, 'iiif-image'),
          description: `CDL ${stage.name}: CloudFront signs requests to the IIIF Function URL`,
        }),
      },
    );
    const iiifBehavior: cloudfront.BehaviorOptions = {
      origin: iiifOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
      cachedMethods: cloudfront.CachedMethods.CACHE_GET_HEAD_OPTIONS,
      cachePolicy: iiifCachePolicy,
      responseHeadersPolicy: securityHeaders,
      functionAssociations: [
        { function: forwardHost, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
      ],
      compress: true,
    };

    // The Public API is anonymous open data: any site may call it from a browser. CloudFront
    // adds the CORS headers itself, so cached responses carry them whatever the request.
    const publicApiHeaders = new cloudfront.ResponseHeadersPolicy(this, 'PublicApiHeaders', {
      responseHeadersPolicyName: resourceName(stage, 'public-api'),
      comment: `CDL ${stage.name}: security headers and open CORS for the Public API`,
      securityHeadersBehavior,
      corsBehavior: {
        accessControlAllowCredentials: false,
        accessControlAllowHeaders: ['*'],
        accessControlAllowMethods: ['GET', 'HEAD', 'OPTIONS'],
        accessControlAllowOrigins: ['*'],
        accessControlExposeHeaders: ['Server-Timing'],
        accessControlMaxAge: Duration.days(1),
        originOverride: true,
      },
    });
    const publicApiCachePolicy = new cloudfront.CachePolicy(this, 'PublicApiCachePolicy', {
      cachePolicyName: resourceName(stage, 'public-api'),
      comment: `CDL ${stage.name}: Public API, per Cache-Control, keyed on the query string`,
      defaultTtl: PUBLIC_API_DEFAULT_TTL,
      maxTtl: PUBLIC_API_MAX_TTL,
      minTtl: Duration.seconds(0),
      headerBehavior: cloudfront.CacheHeaderBehavior.none(),
      queryStringBehavior: cloudfront.CacheQueryStringBehavior.all(),
      cookieBehavior: cloudfront.CacheCookieBehavior.none(),
      enableAcceptEncodingGzip: true,
      enableAcceptEncodingBrotli: true,
    });
    const publicApiBehavior: cloudfront.BehaviorOptions = {
      origin: new origins.HttpOrigin(
        `${props.publicApi.apiId}.execute-api.${this.region}.${this.urlSuffix}`,
        {
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
          originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2],
        },
      ),
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
      cachedMethods: cloudfront.CachedMethods.CACHE_GET_HEAD,
      cachePolicy: publicApiCachePolicy,
      // API Gateway routes on its own Host name, so the viewer's must not reach it.
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      responseHeadersPolicy: publicApiHeaders,
      compress: true,
    };

    // Same origin as the Public API, plus the forward-host function: the API builds IIIF ids on
    // the viewer's host, which is therefore part of the cache key.
    const iiifPresentationCachePolicy = new cloudfront.CachePolicy(
      this,
      'IiifPresentationCachePolicy',
      {
        cachePolicyName: resourceName(stage, 'iiif-presentation'),
        comment: `CDL ${stage.name}: IIIF manifests and collections, keyed on the forwarded host`,
        defaultTtl: IIIF_PRESENTATION_TTL,
        maxTtl: IIIF_PRESENTATION_TTL,
        minTtl: Duration.seconds(0),
        headerBehavior: cloudfront.CacheHeaderBehavior.allowList('x-forwarded-host'),
        // The routes take no query parameters.
        queryStringBehavior: cloudfront.CacheQueryStringBehavior.none(),
        cookieBehavior: cloudfront.CacheCookieBehavior.none(),
        enableAcceptEncodingGzip: true,
        enableAcceptEncodingBrotli: true,
      },
    );
    const iiifPresentationBehavior: cloudfront.BehaviorOptions = {
      ...publicApiBehavior,
      cachePolicy: iiifPresentationCachePolicy,
      functionAssociations: [
        { function: forwardHost, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
      ],
    };

    const mediaBehavior = this.mediaBehavior(stage, props.mediaBucket, securityHeadersBehavior);

    const spaRouting = new cloudfront.Function(this, 'SpaRoutingFunction', {
      functionName: resourceName(stage, 'spa-routing'),
      comment: 'Serves /index.html for staff UI routes',
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(SPA_ROUTING_CODE),
    });

    // The HTTP API's default endpoint; the API keeps the /api/admin/v1 prefix, so no rewrite.
    const adminApiOrigin = new origins.HttpOrigin(
      `${props.adminApi.apiId}.execute-api.${this.region}.${this.urlSuffix}`,
      {
        protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
        originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2],
      },
    );
    const adminApiBehavior: cloudfront.BehaviorOptions = {
      origin: adminApiOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      // Per-user answers: never cached. Every viewer header but Host (API Gateway needs its
      // own) reaches the API, including Authorization and If-Match.
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      responseHeadersPolicy: securityHeaders,
      // Uncompressed: CloudFront weakens the ETag of a response it compresses (`W/"3"`), and a
      // weak tag never matches in If-Match, so every write of a record over 1 KB would get 412.
      compress: false,
    };

    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: `CDL ${stage.name}`,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      enableIpv6: true,
      defaultRootObject: 'index.html',
      defaultBehavior: {
        // `Bucket` implements `IBucket.isWebsite?: boolean` as a `boolean | undefined` getter,
        // which exactOptionalPropertyTypes rejects; the cast is sound.
        origin: origins.S3BucketOrigin.withOriginAccessControl(this.uiBucket as s3.IBucket, {
          originAccessControl: new cloudfront.S3OriginAccessControl(this, 'UiOac', {
            originAccessControlName: resourceName(stage, 'ui'),
            description: `CDL ${stage.name}: CloudFront reads the UI bucket`,
          }),
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: uiHeaders,
        functionAssociations: [
          { function: spaRouting, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
        ],
        compress: true,
      },
      additionalBehaviors: {
        ...Object.fromEntries(IIIF_IMAGE_PATHS.map((path) => [path, iiifBehavior])),
        [IIIF_PRESENTATION_PATH]: iiifPresentationBehavior,
        [PUBLIC_API_PATH]: publicApiBehavior,
        [ADMIN_API_PATH]: adminApiBehavior,
        [MEDIA_PATH]: mediaBehavior,
      },
    });
    const uiUrl = `https://${this.distribution.distributionDomainName}`;

    // S11b (ADR 0042): edits on the bus invalidate the Public API answers they made stale.
    this.cacheInvalidator = new CacheInvalidator(this, 'CacheInvalidator', {
      stage,
      eventBus: props.eventBus,
      alarmTopic: props.alarmTopic,
      distribution: this.distribution,
    });

    // Sign-in: the UI client's OAuth settings name this distribution (ADR 0024).
    const uiOrigins = [uiUrl, ...(stage.kind === 'dev' ? [UI_DEV_ORIGIN] : [])];
    new UserPoolClientOAuth(this, 'AdminUiOAuth', {
      stage,
      userPool: props.users.userPool,
      client: props.users.adminUiClient,
      callbackUrls: uiOrigins.map((origin) => `${origin}${UI_CALLBACK_PATH}`),
      logoutUrls: uiOrigins.map((origin) => `${origin}${UI_SIGNED_OUT_PATH}`),
      scopes: UI_OAUTH_SCOPES,
      alarmTopic: props.alarmTopic,
    });

    new AdminUiSite(this, 'AdminUi', {
      stage,
      bucket: this.uiBucket,
      distribution: this.distribution,
      config: {
        stage: stage.name,
        region: stage.env.region,
        userPoolId: props.users.userPool.userPoolId,
        clientId: props.users.adminUiClient.userPoolClientId,
        cognitoDomain,
      },
      theme: readUiTheme(),
    });

    const acknowledge = (id: string, reason: string) => {
      Validations.of(this.distribution).acknowledge({ id, reason });
    };
    acknowledge(
      'AwsSolutions-CFR1',
      'Public library collections are served worldwide; no geo restriction applies.',
    );
    acknowledge(
      'AwsSolutions-CFR2',
      'No WAF in sandbox stages (build plan §6.10: optional on demo, ~$8/month); the origins ' +
        'accept only CloudFront-signed requests.',
    );
    acknowledge(
      'AwsSolutions-CFR3',
      'CloudFront access logging arrives with the observability slice (S12); Lambda logs and ' +
        'S3 server access logs cover the origins meanwhile.',
    );
    acknowledge(
      'AwsSolutions-CFR4',
      'Sandbox stages use the default *.cloudfront.net certificate, for which CloudFront fixes ' +
        'the security policy; a custom domain with TLSv1.2_2021 comes with production.',
    );

    new CfnOutput(this, 'DistributionId', { value: this.distribution.distributionId });
    new CfnOutput(this, 'DistributionDomainName', {
      value: this.distribution.distributionDomainName,
    });
    new CfnOutput(this, 'IiifImageBaseUrl', {
      value: `https://${this.distribution.distributionDomainName}/iiif/3`,
    });
    new CfnOutput(this, 'PublicApiBaseUrl', {
      value: `https://${this.distribution.distributionDomainName}/api/v1`,
    });
    new CfnOutput(this, 'AdminApiBaseUrl', {
      value: `https://${this.distribution.distributionDomainName}/api/admin/v1`,
    });
    new CfnOutput(this, 'IiifPresentationBaseUrl', {
      value: `https://${this.distribution.distributionDomainName}/api/v1/iiif`,
    });
    new CfnOutput(this, 'MediaBaseUrl', {
      value: `https://${this.distribution.distributionDomainName}/media`,
    });
    new CfnOutput(this, 'CacheInvalidatorDeadLetterQueueUrl', {
      value: this.cacheInvalidator.deadLetters.queueUrl,
    });
    new CfnOutput(this, 'IiifImageFunctionName', { value: this.iiifImage.function.functionName });
    new CfnOutput(this, 'IiifImageFunctionUrl', { value: this.iiifImage.functionUrl.url });
    new CfnOutput(this, 'UiBucketName', { value: this.uiBucket.bucketName });
    new CfnOutput(this, 'AdminUiUrl', { value: `${uiUrl}/` });
    new CfnOutput(this, 'CognitoDomainUrl', { value: cognitoDomain });
  }

  /**
   * `/media/*` (ADR 0032): the media bucket through OAC, cached a year, CORS open like the
   * Public API so the public site (another origin) can play streams and load captions. The
   * bucket is imported by name: its policy (Data stack) already lets this account's
   * distributions read `media/*`, and CDK must not try to add one naming this distribution
   * (the cycle of ADR 0016). S3 answers the preflights, so the CORS request headers reach it.
   */
  private mediaBehavior(
    stage: StageConfig,
    bucket: CdlBucket,
    securityHeadersBehavior: cloudfront.ResponseSecurityHeadersBehavior,
  ): cloudfront.BehaviorOptions {
    const media = s3.Bucket.fromBucketAttributes(this, 'MediaBucket', {
      bucketName: bucket.literalName,
      region: stage.env.region,
    });
    Annotations.of(this).acknowledgeWarning(
      '@aws-cdk/aws-cloudfront-origins:updateImportedBucketPolicyOac',
      'The Data stack gives the media bucket its CloudFront read statement (ADR 0032).',
    );
    const cachePolicy = new cloudfront.CachePolicy(this, 'MediaCachePolicy', {
      cachePolicyName: resourceName(stage, 'media'),
      comment: `CDL ${stage.name}: media streams, captions and downloads`,
      defaultTtl: MEDIA_TTL,
      maxTtl: MEDIA_TTL,
      minTtl: Duration.seconds(0),
      headerBehavior: cloudfront.CacheHeaderBehavior.none(),
      queryStringBehavior: cloudfront.CacheQueryStringBehavior.none(),
      cookieBehavior: cloudfront.CacheCookieBehavior.none(),
      // Segments are compressed video and audio already.
      enableAcceptEncodingGzip: false,
      enableAcceptEncodingBrotli: false,
    });
    const headers = new cloudfront.ResponseHeadersPolicy(this, 'MediaHeaders', {
      responseHeadersPolicyName: resourceName(stage, 'media'),
      comment: `CDL ${stage.name}: security headers and open CORS for media`,
      securityHeadersBehavior,
      corsBehavior: {
        accessControlAllowCredentials: false,
        accessControlAllowHeaders: ['*'],
        accessControlAllowMethods: ['GET', 'HEAD', 'OPTIONS'],
        accessControlAllowOrigins: ['*'],
        accessControlExposeHeaders: ['Content-Length', 'Content-Range', 'Accept-Ranges'],
        accessControlMaxAge: Duration.days(1),
        originOverride: true,
      },
    });
    return {
      origin: origins.S3BucketOrigin.withOriginAccessControl(media, {
        originAccessControl: new cloudfront.S3OriginAccessControl(this, 'MediaOac', {
          originAccessControlName: resourceName(stage, 'media'),
          description: `CDL ${stage.name}: CloudFront reads the media bucket`,
        }),
      }),
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
      cachedMethods: cloudfront.CachedMethods.CACHE_GET_HEAD_OPTIONS,
      cachePolicy,
      originRequestPolicy: cloudfront.OriginRequestPolicy.CORS_S3_ORIGIN,
      responseHeadersPolicy: headers,
      compress: false,
    };
  }
}
