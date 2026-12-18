import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminInitiateAuthCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import { randomBytes } from 'node:crypto';
import { usesExistingStaff } from './admin-api.js';
import { awsClientConfig } from './stage.js';

export type StaffRole = 'admin' | 'editor' | 'viewer' | 'none';

export interface StaffUser {
  readonly username: string;
  readonly password: string;
  readonly role: StaffRole;
}

/**
 * Throwaway staff users in one stage's pool (AdminCreateUser, as ADR 0019 allows outside demo
 * and share),
 * with permanent passwords so they can also sign in through managed login. `deleteAll` removes
 * every user this instance created.
 */
export class StaffUsers {
  private readonly cognito = new CognitoIdentityProviderClient(awsClientConfig);
  private readonly created: string[] = [];

  constructor(
    private readonly userPoolId: string,
    private readonly clientId: string,
    private readonly run: string,
  ) {}

  async create(role: StaffRole): Promise<StaffUser> {
    const stage = process.env['CDL_STAGE'];
    if (usesExistingStaff(stage)) {
      throw new Error(`No AdminCreateUser on ${String(stage)} (ADR 0019)`);
    }
    const username = `${this.run}-${role}`;
    await this.cognito.send(
      new AdminCreateUserCommand({
        UserPoolId: this.userPoolId,
        Username: username,
        MessageAction: 'SUPPRESS',
        UserAttributes: [
          { Name: 'email', Value: `${username}@example.invalid` },
          { Name: 'email_verified', Value: 'true' },
        ],
      }),
    );
    this.created.push(username);
    // Satisfies the pool policy: 12+ characters with upper, lower, digit and symbol.
    const password = `Aa1!${randomBytes(18).toString('base64url')}`;
    await this.cognito.send(
      new AdminSetUserPasswordCommand({
        UserPoolId: this.userPoolId,
        Username: username,
        Password: password,
        Permanent: true,
      }),
    );
    if (role !== 'none') {
      await this.cognito.send(
        new AdminAddUserToGroupCommand({
          UserPoolId: this.userPoolId,
          Username: username,
          GroupName: role,
        }),
      );
    }
    return { username, password, role };
  }

  /** An access token for `user` (ADMIN_USER_PASSWORD_AUTH; IAM callers only, never on demo). */
  async accessToken(user: StaffUser): Promise<string> {
    const { AuthenticationResult } = await this.cognito.send(
      new AdminInitiateAuthCommand({
        UserPoolId: this.userPoolId,
        ClientId: this.clientId,
        AuthFlow: 'ADMIN_USER_PASSWORD_AUTH',
        AuthParameters: { USERNAME: user.username, PASSWORD: user.password },
      }),
    );
    if (!AuthenticationResult?.AccessToken) throw new Error(`No token for ${user.username}`);
    return AuthenticationResult.AccessToken;
  }

  async deleteAll(): Promise<void> {
    await Promise.all(
      this.created.map((username) =>
        this.cognito.send(
          new AdminDeleteUserCommand({ UserPoolId: this.userPoolId, Username: username }),
        ),
      ),
    );
    this.created.length = 0;
  }
}

export function required(outputs: Record<string, string>, key: string): string {
  const value = outputs[key];
  if (value === undefined || value === '') throw new Error(`Missing stack output ${key}`);
  return value;
}
