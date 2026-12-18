import { Validations } from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import type * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { readFileSync } from 'node:fs';
import { resourceName, type StageConfig } from '../stages.js';

const HTTP_METHODS: Record<string, apigwv2.HttpMethod> = {
  get: apigwv2.HttpMethod.GET,
  post: apigwv2.HttpMethod.POST,
  put: apigwv2.HttpMethod.PUT,
  patch: apigwv2.HttpMethod.PATCH,
  delete: apigwv2.HttpMethod.DELETE,
};

export interface OpenApiOperation {
  readonly method: apigwv2.HttpMethod;
  /** Full path including the server base path, e.g. `/api/admin/v1/works/{id}`. */
  readonly path: string;
}

/** The server base path and every operation of an OpenAPI document on disk. */
export function openApiOperations(file: string): {
  readonly basePath: string;
  readonly operations: OpenApiOperation[];
} {
  const doc = JSON.parse(readFileSync(file, 'utf8')) as {
    servers?: { url: string }[];
    paths: Record<string, Record<string, unknown>>;
  };
  const basePath = doc.servers?.[0]?.url ?? '';
  const operations = Object.entries(doc.paths).flatMap(([path, item]) =>
    Object.keys(item).map((method) => {
      const httpMethod = HTTP_METHODS[method];
      if (httpMethod === undefined) throw new Error(`Unsupported method ${method} ${path}`);
      return { method: httpMethod, path: `${basePath}${path}` };
    }),
  );
  return { basePath, operations };
}

export interface OpenApiHttpApiProps {
  readonly stage: StageConfig;
  /** Short name: the API is `cdl-<stage>-<name>`, its access logs `/cdl-<stage>/api/<name>`. */
  readonly name: string;
  readonly description: string;
  /** The Lambda behind every route (payload format 2.0). */
  readonly handler: lambda.IFunction;
  /** The committed OpenAPI document whose operations become the routes. */
  readonly openApiFile: string;
  readonly throttle: { readonly rateLimit: number; readonly burstLimit: number };
  /** Authorizer for every route; none means anonymous routes. */
  readonly authorizer?: apigwv2.IHttpRouteAuthorizer;
  readonly corsPreflight?: apigwv2.CorsPreflightOptions;
}

export interface OpenApiHttpApiParts {
  readonly api: apigwv2.HttpApi;
  readonly basePath: string;
  readonly url: string;
}

/**
 * Builds, inside `scope`, an HTTP API whose routes are exactly the operations of an OpenAPI
 * document, all integrated with one Lambda (build plan §6.2, ADR 0019). No `$default` route:
 * paths outside the document get API Gateway's 404 without invoking the Lambda. One `$default`
 * stage with throttling and JSON access logs (retention per stage). Shared by `HttpApiWithAuth`
 * (Admin API) and `PublicHttpApi`; the children's ids are those S4 deployed.
 */
export function buildOpenApiHttpApi(
  scope: Construct,
  props: OpenApiHttpApiProps,
): OpenApiHttpApiParts {
  const { stage, name } = props;

  const api = new apigwv2.HttpApi(scope, 'Api', {
    apiName: resourceName(stage, name),
    description: props.description,
    createDefaultStage: false,
    ...(props.corsPreflight !== undefined ? { corsPreflight: props.corsPreflight } : {}),
  });

  const accessLogs = new logs.LogGroup(scope, 'AccessLogs', {
    logGroupName: `/${stage.prefix}/api/${name}`,
    retention: stage.logRetention,
    removalPolicy: stage.removalPolicy,
  });
  new apigwv2.HttpStage(scope, 'Stage', {
    httpApi: api,
    stageName: '$default',
    autoDeploy: true,
    throttle: props.throttle,
    accessLogSettings: {
      destination: new apigwv2.LogGroupLogDestination(accessLogs),
      format: apigw.AccessLogFormat.custom(
        JSON.stringify({
          requestId: '$context.requestId',
          ip: '$context.identity.sourceIp',
          time: '$context.requestTime',
          method: '$context.httpMethod',
          routeKey: '$context.routeKey',
          status: '$context.status',
          responseLength: '$context.responseLength',
          latencyMs: '$context.responseLatency',
          integrationLatencyMs: '$context.integrationLatency',
          integrationError: '$context.integrationErrorMessage',
          authorizerError: '$context.authorizer.error',
          sub: '$context.authorizer.claims.sub',
        }),
      ),
    },
  });

  const integration = new HttpLambdaIntegration('Integration', props.handler, {
    payloadFormatVersion: apigwv2.PayloadFormatVersion.VERSION_2_0,
    // One invoke permission for the whole API instead of one per route.
    scopePermissionToRoute: false,
  });
  const { basePath, operations } = openApiOperations(props.openApiFile);
  for (const operation of operations) {
    api.addRoutes({
      path: operation.path,
      methods: [operation.method],
      integration,
      ...(props.authorizer !== undefined ? { authorizer: props.authorizer } : {}),
    });
  }
  return { api, basePath, url: `${api.apiEndpoint}${basePath}` };
}

export type PublicHttpApiProps = Omit<OpenApiHttpApiProps, 'authorizer'>;

/**
 * An anonymous HTTP API from an OpenAPI document (the Public API, ADR 0021): no authorizer,
 * reached mostly through CloudFront, which caches it.
 */
export class PublicHttpApi extends Construct {
  readonly api: apigwv2.HttpApi;
  /** The document's server path, e.g. `/api/v1`. */
  readonly basePath: string;
  /** `https://<id>.execute-api.<region>.amazonaws.com<basePath>`. */
  readonly url: string;

  constructor(scope: Construct, id: string, props: PublicHttpApiProps) {
    super(scope, id);
    const parts = buildOpenApiHttpApi(this, props);
    Validations.of(this).acknowledge({
      id: 'AwsSolutions-APIG4',
      reason:
        'The Public API serves published, public records to anyone (build plan §6.6): it is ' +
        'anonymous by design, read-only, throttled, and returns nothing that is not public.',
    });
    this.api = parts.api;
    this.basePath = parts.basePath;
    this.url = parts.url;
  }
}
