import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminInitiateAuthCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import { createDataApiDatabase, type Database } from '@cdl/db';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidStageName, stageKind } from '../../../infra/lib/stages.js';
import { srpSignIn } from '../../../scripts/lib/cognito-srp.js';
import { awsClientConfig, deploymentTarget, fetchWithRetry, stackOutputs } from './stage.js';

/**
 * A client for the deployed Admin API with real Cognito tokens: one throwaway user per role in
 * the stage pool (AdminCreateUser, signed in with ADMIN_USER_PASSWORD_AUTH, deleted by
 * `close()`), plus a Data API connection for checks the API does not expose.
 *
 * On demo and share, where ADR 0019 rules out both of those calls, the session signs in the stage's
 * existing staff instead (existing-staff mode, S16a): one user per group from the credentials
 * file of `npm run demo -- users` (`.demo-credentials`, or the file `CDL_STAFF_CREDENTIALS`
 * names), with USER_SRP_AUTH like the staff UI. They have no user outside the groups, so tests
 * that call as `none` skip there (`hasRole`).
 */

export const ROLES = ['admin', 'editor', 'viewer', 'none'] as const;
export type Who = (typeof ROLES)[number];

export interface CallOptions {
  readonly body?: unknown;
  readonly ifMatch?: string;
  readonly headers?: Record<string, string>;
  /** Overrides the caller's access token; `null` sends none. */
  readonly token?: string | null;
}

export interface CallResult {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  json(): unknown;
}

export interface AdminApiSession {
  /** Signed in as the stage's existing staff (demo, share) rather than throwaway users. */
  readonly existingStaff: boolean;
  /** Whether the session can call as `who` (existing staff have no `none` user). */
  hasRole(who: Who): boolean;
  readonly baseUrl: string;
  readonly functionName: string;
  readonly db: Database;
  readonly data: Readonly<Record<string, string>>;
  readonly tokens: Readonly<Record<Who, { readonly access: string; readonly id: string }>>;
  usernameOf(who: Who): string;
  /** Calls the Admin API as `who`; retries 503 (Aurora resuming) for up to ~90 s. */
  call(who: Who | null, method: string, path: string, options?: CallOptions): Promise<CallResult>;
  /** Deletes the users (none in existing-staff mode). */
  close(): Promise<void>;
}

/**
 * Whether the integration tests sign in as `stage`'s existing staff instead of creating users:
 * the long-lived stages of kind demo.
 */
export function usesExistingStaff(stage: string | undefined): boolean {
  return stage !== undefined && isValidStageName(stage) && stageKind(stage) === 'demo';
}

const REPO = join(import.meta.dirname, '..', '..', '..');

type StaffCredentials = Record<string, Record<string, { password: string; group: string }>>;

/** `{ username, password }` per group of `stage`'s staff, from the demo credentials file. */
function existingStaff(
  stage: string,
): Partial<Record<Who, { username: string; password: string }>> {
  const file = process.env['CDL_STAFF_CREDENTIALS'] ?? join(REPO, '.demo-credentials');
  if (!existsSync(file)) {
    throw new Error(
      `Existing-staff mode needs ${file} (npm run demo -- users), or CDL_STAFF_CREDENTIALS`,
    );
  }
  const users = (JSON.parse(readFileSync(file, 'utf8')) as StaffCredentials)[stage] ?? {};
  const staff: Partial<Record<Who, { username: string; password: string }>> = {};
  for (const [username, { password, group }] of Object.entries(users)) {
    if ((ROLES as readonly string[]).includes(group)) staff[group as Who] = { username, password };
  }
  return staff;
}

export function required(outputs: Readonly<Record<string, string>>, key: string): string {
  const value = outputs[key];
  if (value === undefined || value === '') throw new Error(`Missing stack output ${key}`);
  return value;
}

export async function openAdminApiSession(stage: string, run: string): Promise<AdminApiSession> {
  const [data, api] = await Promise.all([stackOutputs(stage, 'Data'), stackOutputs(stage, 'Api')]);
  const baseUrl = required(api, 'AdminApiUrl');
  const userPoolId = required(data, 'UserPoolId');
  const clientId = required(data, 'AdminUiClientId');
  const cognito = new CognitoIdentityProviderClient(awsClientConfig);
  const db = createDataApiDatabase(
    {
      resourceArn: required(data, 'ClusterArn'),
      secretArn: required(data, 'SecretArn'),
      database: required(data, 'DatabaseName'),
    },
    { timeoutMs: 100_000, clientConfig: awsClientConfig },
  );
  const existing = usesExistingStaff(stage) ? existingStaff(stage) : undefined;
  const usernameOf = (who: Who) => existing?.[who]?.username ?? `${run}-${who}`;
  const created: string[] = [];
  const tokens = {} as Record<Who, { access: string; id: string }>;

  async function signIn(who: Who): Promise<void> {
    const user = existing?.[who];
    if (user === undefined) return;
    const signed = await srpSignIn({
      region: deploymentTarget.region,
      userPoolId,
      clientId,
      username: user.username,
      password: user.password,
    });
    tokens[who] = { access: signed.accessToken, id: signed.idToken };
  }

  async function createUser(who: Who): Promise<void> {
    const username = usernameOf(who);
    await cognito.send(
      new AdminCreateUserCommand({
        UserPoolId: userPoolId,
        Username: username,
        MessageAction: 'SUPPRESS',
        UserAttributes: [
          { Name: 'email', Value: `${username}@example.invalid` },
          { Name: 'email_verified', Value: 'true' },
        ],
      }),
    );
    created.push(username);
    // Satisfies the pool policy: 12+ characters with upper, lower, digit and symbol.
    const password = `Aa1!${randomBytes(18).toString('base64url')}`;
    await cognito.send(
      new AdminSetUserPasswordCommand({
        UserPoolId: userPoolId,
        Username: username,
        Password: password,
        Permanent: true,
      }),
    );
    if (who !== 'none') {
      await cognito.send(
        new AdminAddUserToGroupCommand({
          UserPoolId: userPoolId,
          Username: username,
          GroupName: who,
        }),
      );
    }
    const { AuthenticationResult } = await cognito.send(
      new AdminInitiateAuthCommand({
        UserPoolId: userPoolId,
        ClientId: clientId,
        AuthFlow: 'ADMIN_USER_PASSWORD_AUTH',
        AuthParameters: { USERNAME: username, PASSWORD: password },
      }),
    );
    if (!AuthenticationResult?.AccessToken || !AuthenticationResult.IdToken) {
      throw new Error(`No tokens for ${username}`);
    }
    tokens[who] = { access: AuthenticationResult.AccessToken, id: AuthenticationResult.IdToken };
  }

  async function call(
    who: Who | null,
    method: string,
    path: string,
    options: CallOptions = {},
  ): Promise<CallResult> {
    const headers: Record<string, string> = { ...options.headers };
    if (who !== null && options.token === undefined && !(who in tokens)) {
      throw new Error(`No ${who} user in this session (existing staff: ${String(!!existing)})`);
    }
    const token = options.token !== undefined ? options.token : who && tokens[who].access;
    if (token !== null) headers['authorization'] = `Bearer ${token}`;
    if (options.ifMatch !== undefined) headers['if-match'] = options.ifMatch;
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    const init = {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    };
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetchWithRetry(`${baseUrl}${path}`, init);
      if (response.status !== 503 || attempt >= 6) {
        const text = await response.text();
        return {
          status: response.status,
          headers: response.headers,
          text,
          json: () => JSON.parse(text) as unknown,
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 15_000));
    }
  }

  if (existing !== undefined) {
    await Promise.all(ROLES.map(signIn));
  } else {
    try {
      await Promise.all(ROLES.map(createUser));
    } catch (error) {
      await deleteUsers(cognito, userPoolId, created);
      throw error;
    }
  }
  return {
    existingStaff: existing !== undefined,
    hasRole: (who) => who in tokens,
    baseUrl,
    functionName: required(api, 'AdminApiFunctionName'),
    db,
    data,
    tokens,
    usernameOf,
    call,
    close: () => deleteUsers(cognito, userPoolId, created),
  };
}

async function deleteUsers(
  cognito: CognitoIdentityProviderClient,
  userPoolId: string,
  usernames: readonly string[],
): Promise<void> {
  await Promise.all(
    usernames.map((username) =>
      cognito.send(new AdminDeleteUserCommand({ UserPoolId: userPoolId, Username: username })),
    ),
  );
}
