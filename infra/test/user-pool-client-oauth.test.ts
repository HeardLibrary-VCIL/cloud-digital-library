import {
  DescribeUserPoolClientCommand,
  ResourceNotFoundException,
  UpdateUserPoolClientCommand,
  type UpdateUserPoolClientCommandInput,
  type UserPoolClientType,
} from '@aws-sdk/client-cognito-identity-provider';
import type { CloudFormationCustomResourceEvent } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { createHandler, updateInput } from '../lib/handlers/user-pool-client-oauth.js';

/** The client as the Data stack creates it (OAuth off), as DescribeUserPoolClient returns it. */
const CLIENT: UserPoolClientType = {
  UserPoolId: 'us-east-1_pool',
  ClientId: 'client-1',
  ClientName: 'cdl-dev-x-admin-ui',
  RefreshTokenValidity: 10_080,
  AccessTokenValidity: 60,
  IdTokenValidity: 60,
  TokenValidityUnits: { AccessToken: 'minutes', IdToken: 'minutes', RefreshToken: 'minutes' },
  ExplicitAuthFlows: [
    'ALLOW_USER_SRP_AUTH',
    'ALLOW_ADMIN_USER_PASSWORD_AUTH',
    'ALLOW_REFRESH_TOKEN_AUTH',
  ],
  PreventUserExistenceErrors: 'ENABLED',
  EnableTokenRevocation: true,
  AuthSessionValidity: 3,
  AllowedOAuthFlowsUserPoolClient: false,
};

const SETTINGS = {
  UserPoolId: 'us-east-1_pool',
  ClientId: 'client-1',
  CallbackURLs: [
    'https://d111.cloudfront.net/auth/callback',
    'http://localhost:5173/auth/callback',
  ],
  LogoutURLs: ['https://d111.cloudfront.net/signed-out'],
  Scopes: ['openid', 'email', 'profile'],
};

function event(
  requestType: 'Create' | 'Update' | 'Delete',
  physicalId = 'client-1-oauth',
): CloudFormationCustomResourceEvent {
  const common = {
    ServiceToken: 'arn',
    ResponseURL: 'https://cfn-response.example/put',
    StackId: 'stack',
    RequestId: 'request',
    LogicalResourceId: 'AdminUiOAuth',
    ResourceType: 'Custom::UserPoolClientOAuth',
    ResourceProperties: { ServiceToken: 'arn', ...SETTINGS },
  };
  if (requestType === 'Create') return { ...common, RequestType: 'Create' };
  if (requestType === 'Update') {
    return {
      ...common,
      RequestType: 'Update',
      PhysicalResourceId: physicalId,
      OldResourceProperties: { ServiceToken: 'arn' },
    };
  }
  return { ...common, RequestType: 'Delete', PhysicalResourceId: physicalId };
}

function harness(fail?: Error) {
  const sent: unknown[] = [];
  const responses: Record<string, unknown>[] = [];
  const handler = createHandler({
    cognito: {
      send: (command: unknown) => {
        sent.push(command);
        if (fail !== undefined) return Promise.reject(fail);
        return Promise.resolve(
          command instanceof DescribeUserPoolClientCommand ? { UserPoolClient: CLIENT } : {},
        );
      },
    } as never,
    respond: (url, body) => {
      responses.push({ url, ...(JSON.parse(body) as Record<string, unknown>) });
      return Promise.resolve();
    },
  });
  const updates = () =>
    sent
      .filter((c): c is UpdateUserPoolClientCommand => c instanceof UpdateUserPoolClientCommand)
      .map((c) => c.input);
  return { handler, sent, responses, updates };
}

describe('updateInput', () => {
  it('keeps every other client setting and turns on the code flow', () => {
    const input = updateInput(CLIENT, SETTINGS);
    expect(input).toMatchObject({
      ClientName: CLIENT.ClientName,
      ExplicitAuthFlows: CLIENT.ExplicitAuthFlows,
      TokenValidityUnits: CLIENT.TokenValidityUnits,
      RefreshTokenValidity: 10_080,
      PreventUserExistenceErrors: 'ENABLED',
      EnableTokenRevocation: true,
      AllowedOAuthFlowsUserPoolClient: true,
      AllowedOAuthFlows: ['code'],
      AllowedOAuthScopes: SETTINGS.Scopes,
      SupportedIdentityProviders: ['COGNITO'],
      CallbackURLs: SETTINGS.CallbackURLs,
      LogoutURLs: SETTINGS.LogoutURLs,
      DefaultRedirectURI: SETTINGS.CallbackURLs[0],
    } satisfies Partial<UpdateUserPoolClientCommandInput>);
    expect(input.AllowedOAuthFlows).not.toContain('implicit');
  });

  it('keeps identity providers already on the client (e.g. Entra ID later)', () => {
    expect(
      updateInput({ ...CLIENT, SupportedIdentityProviders: ['COGNITO', 'EntraID'] }, SETTINGS)
        .SupportedIdentityProviders,
    ).toEqual(['COGNITO', 'EntraID']);
  });

  it('turns OAuth off again without OAuth settings', () => {
    const input = updateInput(CLIENT, undefined);
    expect(input.AllowedOAuthFlowsUserPoolClient).toBe(false);
    expect(input).not.toHaveProperty('CallbackURLs');
    expect(input.ExplicitAuthFlows).toEqual(CLIENT.ExplicitAuthFlows);
  });
});

describe('handler', () => {
  it.each(['Create', 'Update'] as const)(
    '%s: reads the client, enables OAuth, reports success',
    async (type) => {
      const t = harness();
      await t.handler(event(type));
      expect(t.sent[0]).toBeInstanceOf(DescribeUserPoolClientCommand);
      expect(t.updates()[0]).toMatchObject({ AllowedOAuthFlowsUserPoolClient: true });
      expect(t.responses).toEqual([
        expect.objectContaining({
          url: 'https://cfn-response.example/put',
          Status: 'SUCCESS',
          PhysicalResourceId: 'client-1-oauth',
          RequestId: 'request',
          LogicalResourceId: 'AdminUiOAuth',
        }),
      ]);
    },
  );

  it('Delete: turns OAuth off on its own client only', async () => {
    const own = harness();
    await own.handler(event('Delete'));
    expect(own.updates()[0]).toMatchObject({ AllowedOAuthFlowsUserPoolClient: false });
    const replaced = harness();
    await replaced.handler(event('Delete', 'old-client-oauth'));
    expect(replaced.sent).toEqual([]);
    expect(replaced.responses[0]).toMatchObject({ Status: 'SUCCESS' });
  });

  it('Delete: succeeds when the client is already gone', async () => {
    const t = harness(new ResourceNotFoundException({ message: 'gone', $metadata: {} }));
    await t.handler(event('Delete'));
    expect(t.responses[0]).toMatchObject({ Status: 'SUCCESS' });
  });

  it('reports failures to CloudFormation instead of timing out', async () => {
    const t = harness(new Error('AccessDenied'));
    await t.handler(event('Create'));
    expect(t.responses[0]).toMatchObject({ Status: 'FAILED', Reason: 'Error: AccessDenied' });
  });
});
