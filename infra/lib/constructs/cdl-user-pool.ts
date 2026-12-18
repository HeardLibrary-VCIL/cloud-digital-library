import { Duration, Validations } from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import { Construct } from 'constructs';
import { resourceName, type StageConfig } from '../stages.js';

/** Cognito groups, lowest to highest (mirrors `ROLES` in `@cdl/admin-api`). */
export const USER_GROUPS = [
  { name: 'viewer', description: 'Reads works, collections and reference data' },
  { name: 'editor', description: 'Creates and edits works and collections' },
  { name: 'admin', description: 'Everything editors can do, plus deletes' },
] as const;

export interface CdlUserPoolProps {
  readonly stage: StageConfig;
}

/**
 * Prefix of the stage's Cognito domain, `cdl-<stage>-<account>`: domain prefixes are unique
 * per region across all AWS accounts, so the account number keeps them ours.
 */
export function cognitoDomainPrefix(stage: StageConfig): string {
  return resourceName(stage, stage.env.account);
}

/** Base URL of the stage's managed login, e.g. `https://cdl-dev-mz-<account>.auth.us-east-1.amazoncognito.com`. */
export function cognitoDomainUrl(stage: StageConfig): string {
  return `https://${cognitoDomainPrefix(stage)}.auth.${stage.env.region}.amazoncognito.com`;
}

/**
 * The stage's staff user pool (D1, ADR 0005, ADR 0019): no self sign-up and no federation yet
 * (an institution's identity provider, e.g. Entra ID, is federated into it later), sign-in with
 * username or email, a strong password policy and optional TOTP MFA, plus the
 * `admin`/`editor`/`viewer` groups whose names appear in the access token's `cognito:groups`
 * claim.
 *
 * One public client (no secret) serves the admin UI and the HTTP API JWT authorizer's audience.
 * The stage's Cognito domain hosts managed login (version 2, Cognito's default branding). The
 * client's OAuth settings (authorization code + PKCE, the CloudFront callback and sign-out URLs)
 * are applied by the Edge stack, which knows the distribution's domain (ADR 0024); this stack
 * leaves OAuth off. Outside demo the client also allows ADMIN_USER_PASSWORD_AUTH, which only
 * IAM principals can call, so integration tests can mint tokens for their own throwaway users.
 */
export class CdlUserPool extends Construct {
  readonly userPool: cognito.UserPool;
  readonly adminUiClient: cognito.UserPoolClient;
  readonly groups: Record<(typeof USER_GROUPS)[number]['name'], cognito.UserPoolGroup>;
  readonly domain: cognito.UserPoolDomain;

  constructor(scope: Construct, id: string, props: CdlUserPoolProps) {
    super(scope, id);
    const { stage } = props;

    this.userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: resourceName(stage, 'users'),
      featurePlan: cognito.FeaturePlan.ESSENTIALS,
      selfSignUpEnabled: false,
      signInAliases: { username: true, email: true },
      signInCaseSensitive: false,
      autoVerify: { email: true },
      keepOriginal: { email: true },
      standardAttributes: { email: { required: true, mutable: true } },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
        tempPasswordValidity: Duration.days(3),
      },
      mfa: cognito.Mfa.OPTIONAL,
      mfaSecondFactor: { sms: false, otp: true },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      userInvitation: {
        emailSubject: `Cloud Digital Library (${stage.name}): your staff account`,
        emailBody:
          'Your Cloud Digital Library staff account is ready. Username: {username}. ' +
          'Temporary password: {####} (change it at first sign-in).',
      },
      deletionProtection: stage.terminationProtection,
      removalPolicy: stage.removalPolicy,
    });

    // Precedence decides which group's IAM role Cognito would pick; it mirrors the role order.
    const groups = {} as Record<(typeof USER_GROUPS)[number]['name'], cognito.UserPoolGroup>;
    USER_GROUPS.forEach((group, index) => {
      groups[group.name] = this.userPool.addGroup(`${group.name}Group`, {
        groupName: group.name,
        description: group.description,
        precedence: USER_GROUPS.length - 1 - index,
      });
    });
    this.groups = groups;

    this.adminUiClient = this.userPool.addClient('AdminUiClient', {
      userPoolClientName: resourceName(stage, 'admin-ui'),
      generateSecret: false,
      authFlows: { userSrp: true, adminUserPassword: stage.kind !== 'demo' },
      disableOAuth: true,
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      accessTokenValidity: Duration.hours(1),
      idTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(7),
    });

    this.domain = this.userPool.addDomain('Domain', {
      cognitoDomain: { domainPrefix: cognitoDomainPrefix(stage) },
      managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
    });
    // Managed login (v2) shows a client's pages only once the client has a branding style.
    const branding = new cognito.CfnManagedLoginBranding(this, 'AdminUiBranding', {
      userPoolId: this.userPool.userPoolId,
      clientId: this.adminUiClient.userPoolClientId,
      useCognitoProvidedValues: true,
    });
    branding.node.addDependency(this.domain);

    const pool = Validations.of(this.userPool);
    pool.acknowledge({
      id: 'AwsSolutions-COG2',
      reason:
        'MFA is optional (TOTP) for the minimal pool of D1; staff MFA will be enforced by the ' +
        "institution's identity provider (e.g. Entra ID) once it is federated into this pool.",
    });
    pool.acknowledge({
      id: 'AwsSolutions-COG8',
      reason:
        'Threat protection needs the Plus feature plan, a per-user cost ' +
        'the PoC avoids; the pool has no self sign-up and admins create every user.',
    });
  }
}
