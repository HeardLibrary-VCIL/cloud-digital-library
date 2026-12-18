import { CustomResource, Duration, Stack } from 'aws-cdk-lib';
import type * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { OAuthSettings } from '../handlers/user-pool-client-oauth.js';
import type { StageConfig } from '../stages.js';
import { CdlFunction, REPO_ROOT } from './cdl-function.js';

export interface UserPoolClientOAuthProps {
  readonly stage: StageConfig;
  readonly userPool: cognito.IUserPool;
  readonly client: cognito.UserPoolClient;
  /** Allowed redirect URIs after sign-in; the first is the default. */
  readonly callbackUrls: string[];
  readonly logoutUrls: string[];
  readonly scopes: string[];
  readonly alarmTopic: sns.ITopic;
}

/**
 * Enables the authorization-code flow (PKCE is enforced by the public client itself) on a user
 * pool client that lives in another stack, with callback URLs that are only known here
 * (ADR 0024). A custom resource reads the client back and updates only its OAuth settings.
 *
 * The client definition's fingerprint is a property, so when a Data stack deploy rewrites the
 * client (and with it, the OAuth settings), the next Edge deploy of the same `deploy` run
 * applies them again.
 */
export class UserPoolClientOAuth extends Construct {
  constructor(scope: Construct, id: string, props: UserPoolClientOAuthProps) {
    super(scope, id);
    const { stage, userPool, client } = props;

    const fn = new CdlFunction(this, 'Function', {
      stage,
      name: 'user-pool-client-oauth',
      description: `Applies the admin UI client's OAuth settings in ${stage.prefix}`,
      entry: join(REPO_ROOT, 'infra/lib/handlers/user-pool-client-oauth.ts'),
      memorySize: 256,
      timeout: Duration.minutes(1),
      alarmTopic: props.alarmTopic,
    });
    fn.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ConfigureAdminUiClient',
        actions: ['cognito-idp:DescribeUserPoolClient', 'cognito-idp:UpdateUserPoolClient'],
        resources: [userPool.userPoolArn],
      }),
    );

    const clientResource = client.node.defaultChild as unknown as {
      _toCloudFormation(): unknown;
    };
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(Stack.of(client).resolve(clientResource._toCloudFormation())))
      .digest('hex');

    const properties: OAuthSettings = {
      UserPoolId: userPool.userPoolId,
      ClientId: client.userPoolClientId,
      CallbackURLs: props.callbackUrls,
      LogoutURLs: props.logoutUrls,
      Scopes: props.scopes,
      ClientFingerprint: fingerprint,
    };
    new CustomResource(this, 'Resource', {
      serviceToken: fn.function.functionArn,
      resourceType: 'Custom::UserPoolClientOAuth',
      properties,
    });
  }
}
