import type * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpUserPoolAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import type * as cognito from 'aws-cdk-lib/aws-cognito';
import { Construct } from 'constructs';
import { resourceName } from '../stages.js';
import { buildOpenApiHttpApi, type OpenApiHttpApiProps } from './openapi-http-api.js';

export { openApiOperations, type OpenApiOperation } from './openapi-http-api.js';

export interface HttpApiWithAuthProps extends Omit<OpenApiHttpApiProps, 'authorizer'> {
  /** Tokens must be issued by this pool to one of these clients (the JWT audience). */
  readonly userPool: cognito.IUserPool;
  readonly userPoolClients: cognito.IUserPoolClient[];
}

/**
 * An HTTP API whose routes are exactly the operations of an OpenAPI document, each behind a
 * Cognito JWT authorizer and integrated with one Lambda (build plan §6.2, ADR 0019). No
 * `$default` route: paths outside the document get API Gateway's 404 without invoking the
 * Lambda. One `$default` stage with throttling and JSON access logs (retention per stage).
 */
export class HttpApiWithAuth extends Construct {
  readonly api: apigwv2.HttpApi;
  /** The document's server path, e.g. `/api/admin/v1`. */
  readonly basePath: string;
  /** `https://<id>.execute-api.<region>.amazonaws.com<basePath>`. */
  readonly url: string;

  constructor(scope: Construct, id: string, props: HttpApiWithAuthProps) {
    super(scope, id);
    const { userPool, userPoolClients, ...api } = props;
    const authorizer = new HttpUserPoolAuthorizer('CognitoAuthorizer', userPool, {
      authorizerName: resourceName(props.stage, `${props.name}-cognito`),
      userPoolClients,
    });
    const parts = buildOpenApiHttpApi(this, { ...api, authorizer });
    this.api = parts.api;
    this.basePath = parts.basePath;
    this.url = parts.url;
  }
}
