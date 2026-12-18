import {
  CognitoIdentityProviderClient,
  DescribeUserPoolClientCommand,
  ResourceNotFoundException,
  UpdateUserPoolClientCommand,
  type UpdateUserPoolClientCommandInput,
  type UserPoolClientType,
} from '@aws-sdk/client-cognito-identity-provider';
import type { CloudFormationCustomResourceEvent } from 'aws-lambda';

/**
 * Custom resource `Custom::UserPoolClientOAuth` (Edge stack, ADR 0024): turns on the
 * authorization-code flow of the Data stack's admin UI client with the distribution's callback
 * and sign-out URLs, which the Data stack cannot know (the distribution comes later). Every
 * other client setting is read back and kept, because UpdateUserPoolClient resets what it is
 * not given. On delete the client returns to its Data stack state (OAuth off).
 */

export interface OAuthSettings {
  readonly UserPoolId: string;
  readonly ClientId: string;
  readonly CallbackURLs: string[];
  readonly LogoutURLs: string[];
  readonly Scopes: string[];
  /** Changes whenever the Data stack's client definition does, so this re-applies after it. */
  readonly ClientFingerprint?: string;
}

/** UpdateUserPoolClient input that keeps every setting of `current` except the OAuth ones. */
export function updateInput(
  current: UserPoolClientType,
  oauth: Pick<OAuthSettings, 'CallbackURLs' | 'LogoutURLs' | 'Scopes'> | undefined,
): UpdateUserPoolClientCommandInput {
  const base: UpdateUserPoolClientCommandInput = {
    UserPoolId: current.UserPoolId,
    ClientId: current.ClientId,
    ClientName: current.ClientName,
    RefreshTokenValidity: current.RefreshTokenValidity,
    AccessTokenValidity: current.AccessTokenValidity,
    IdTokenValidity: current.IdTokenValidity,
    TokenValidityUnits: current.TokenValidityUnits,
    ReadAttributes: current.ReadAttributes,
    WriteAttributes: current.WriteAttributes,
    ExplicitAuthFlows: current.ExplicitAuthFlows,
    PreventUserExistenceErrors: current.PreventUserExistenceErrors,
    EnableTokenRevocation: current.EnableTokenRevocation,
    EnablePropagateAdditionalUserContextData: current.EnablePropagateAdditionalUserContextData,
    AuthSessionValidity: current.AuthSessionValidity,
    AnalyticsConfiguration: current.AnalyticsConfiguration,
    RefreshTokenRotation: current.RefreshTokenRotation,
  };
  if (oauth === undefined) {
    return { ...base, AllowedOAuthFlowsUserPoolClient: false };
  }
  return {
    ...base,
    SupportedIdentityProviders: current.SupportedIdentityProviders?.length
      ? current.SupportedIdentityProviders
      : ['COGNITO'],
    AllowedOAuthFlowsUserPoolClient: true,
    AllowedOAuthFlows: ['code'],
    AllowedOAuthScopes: oauth.Scopes,
    CallbackURLs: oauth.CallbackURLs,
    LogoutURLs: oauth.LogoutURLs,
    DefaultRedirectURI: oauth.CallbackURLs[0],
  };
}

export interface Dependencies {
  readonly cognito: Pick<CognitoIdentityProviderClient, 'send'>;
  readonly respond: (url: string, body: string) => Promise<void>;
}

async function apply(deps: Dependencies, settings: OAuthSettings, enable: boolean) {
  const { UserPoolClient } = await deps.cognito.send(
    new DescribeUserPoolClientCommand({
      UserPoolId: settings.UserPoolId,
      ClientId: settings.ClientId,
    }),
  );
  if (UserPoolClient === undefined) throw new Error(`Client ${settings.ClientId} not found`);
  await deps.cognito.send(
    new UpdateUserPoolClientCommand(updateInput(UserPoolClient, enable ? settings : undefined)),
  );
}

export function createHandler(deps: Dependencies) {
  return async (event: CloudFormationCustomResourceEvent): Promise<void> => {
    const settings = event.ResourceProperties as unknown as OAuthSettings & {
      ServiceToken: string;
    };
    const physicalId = `${settings.ClientId}-oauth`;
    let status: 'SUCCESS' | 'FAILED' = 'SUCCESS';
    let reason: string | undefined;
    try {
      if (event.RequestType === 'Delete') {
        // A replaced resource (new client) must not switch the new client's OAuth off.
        if (event.PhysicalResourceId === physicalId) await apply(deps, settings, false);
      } else {
        await apply(deps, settings, true);
      }
    } catch (error) {
      if (!(event.RequestType === 'Delete' && error instanceof ResourceNotFoundException)) {
        status = 'FAILED';
        reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        console.error(JSON.stringify({ message: 'OAuth update failed', reason }));
      }
    }
    await deps.respond(
      event.ResponseURL,
      JSON.stringify({
        Status: status,
        Reason: reason ?? 'See the function log',
        PhysicalResourceId: physicalId,
        StackId: event.StackId,
        RequestId: event.RequestId,
        LogicalResourceId: event.LogicalResourceId,
      }),
    );
  };
}

export const handler = createHandler({
  cognito: new CognitoIdentityProviderClient({}),
  respond: async (url, body) => {
    const response = await fetch(url, {
      method: 'PUT',
      body,
      headers: { 'content-type': '' },
    });
    if (!response.ok) throw new Error(`CloudFormation response: HTTP ${String(response.status)}`);
  },
});
