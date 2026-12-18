import {
  CognitoIdentityProviderClient,
  InitiateAuthCommand,
  RespondToAuthChallengeCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { createHash, createHmac, randomBytes } from 'node:crypto';

/**
 * Cognito sign-in with USER_SRP_AUTH, the only flow the demo stage's public client allows
 * besides managed login (ADR 0019: no ADMIN_USER_PASSWORD_AUTH on demo). This is the SRP-6a
 * variant of the AWS SDKs (amazon-cognito-identity-js): the 3072-bit group of RFC 5054, SHA-256,
 * and an HKDF-derived key that signs the challenge's secret block. The password never leaves
 * this process.
 */

const N = BigInt(
  '0x' +
    'FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DD' +
    'EF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED' +
    'EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F' +
    '83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B' +
    'E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183995497CEA956AE515D2261898FA0510' +
    '15728E5A8AAAC42DAD33170D04507A33A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7' +
    'ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864D87602733EC86A64521F2B18177B200C' +
    'BBE117577A615D6C770988C0BAD946E208E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF',
);
const g = 2n;

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let b = base % modulus;
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus;
    b = (b * b) % modulus;
    e >>= 1n;
  }
  return result;
}

const mod = (a: bigint, m: bigint) => ((a % m) + m) % m;

/** Hex of a positive integer as Java's BigInteger.toByteArray would sign it: even length, high bit clear. */
export function padHex(value: bigint | string): string {
  let hex = typeof value === 'bigint' ? value.toString(16) : value;
  if (hex.length % 2 === 1) hex = `0${hex}`;
  else if ('89abcdefABCDEF'.includes(hex[0] ?? '')) hex = `00${hex}`;
  return hex;
}

const sha256Hex = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const hexHash = (hex: string) => sha256Hex(Buffer.from(hex, 'hex')).padStart(64, '0');

const k = BigInt(`0x${hexHash(`${padHex(N)}${padHex(g)}`)}`);

function hkdf(ikm: Buffer, salt: Buffer): Buffer {
  const prk = createHmac('sha256', salt).update(ikm).digest();
  const info = Buffer.concat([Buffer.from('Caldera Derived Key', 'utf8'), Buffer.from([1])]);
  return createHmac('sha256', prk).update(info).digest().subarray(0, 16);
}

/** `Tue Oct 9 08:39:01 UTC 2026`: the timestamp format Cognito expects (day not padded). */
export function srpTimestamp(now = new Date()): string {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  const two = (n: number) => String(n).padStart(2, '0');
  const time = `${two(now.getUTCHours())}:${two(now.getUTCMinutes())}:${two(now.getUTCSeconds())}`;
  return `${days[now.getUTCDay()] ?? ''} ${months[now.getUTCMonth()] ?? ''} ${String(now.getUTCDate())} ${time} UTC ${String(now.getUTCFullYear())}`;
}

/**
 * The password claim for a PASSWORD_VERIFIER challenge, given the client's secret `a` (and
 * `A = g^a`). Exported for tests.
 */
export function passwordClaim(input: {
  readonly userPoolId: string;
  readonly userIdForSrp: string;
  readonly password: string;
  readonly a: bigint;
  readonly srpB: string;
  readonly salt: string;
  readonly secretBlock: string;
  readonly timestamp: string;
}): string {
  const A = modPow(g, input.a, N);
  const B = BigInt(`0x${input.srpB}`);
  if (mod(B, N) === 0n) throw new Error('Cognito sent an invalid SRP_B');
  const u = BigInt(`0x${hexHash(`${padHex(A)}${padHex(B)}`)}`);
  if (u === 0n) throw new Error('SRP u is zero');
  const poolName = input.userPoolId.split('_')[1] ?? '';
  const identity = sha256Hex(`${poolName}${input.userIdForSrp}:${input.password}`).padStart(
    64,
    '0',
  );
  const x = BigInt(`0x${hexHash(`${padHex(input.salt)}${identity}`)}`);
  const S = modPow(mod(B - k * modPow(g, x, N), N), input.a + u * x, N);
  const key = hkdf(Buffer.from(padHex(S), 'hex'), Buffer.from(padHex(u), 'hex'));
  return createHmac('sha256', key)
    .update(
      Buffer.concat([
        Buffer.from(poolName, 'utf8'),
        Buffer.from(input.userIdForSrp, 'utf8'),
        Buffer.from(input.secretBlock, 'base64'),
        Buffer.from(input.timestamp, 'utf8'),
      ]),
    )
    .digest('base64');
}

export interface SrpTokens {
  readonly accessToken: string;
  readonly idToken: string;
  readonly expiresIn: number;
}

/** Signs `username` in with USER_SRP_AUTH and returns the tokens (no MFA challenge expected). */
export async function srpSignIn(input: {
  readonly region: string;
  readonly userPoolId: string;
  readonly clientId: string;
  readonly username: string;
  readonly password: string;
}): Promise<SrpTokens> {
  // InitiateAuth and RespondToAuthChallenge need no AWS credentials (they are sent unsigned).
  const cognito = new CognitoIdentityProviderClient({ region: input.region });
  let a = 0n;
  while (a === 0n) a = mod(BigInt(`0x${randomBytes(128).toString('hex')}`), N);
  const A = modPow(g, a, N);
  const started = await cognito.send(
    new InitiateAuthCommand({
      AuthFlow: 'USER_SRP_AUTH',
      ClientId: input.clientId,
      AuthParameters: { USERNAME: input.username, SRP_A: A.toString(16) },
    }),
  );
  const params = started.ChallengeParameters ?? {};
  if (started.ChallengeName !== 'PASSWORD_VERIFIER') {
    throw new Error(`Unexpected challenge ${String(started.ChallengeName)}`);
  }
  const userIdForSrp = params['USER_ID_FOR_SRP'] ?? input.username;
  const secretBlock = params['SECRET_BLOCK'] ?? '';
  const timestamp = srpTimestamp();
  const signature = passwordClaim({
    userPoolId: input.userPoolId,
    userIdForSrp,
    password: input.password,
    a,
    srpB: params['SRP_B'] ?? '',
    salt: params['SALT'] ?? '',
    secretBlock,
    timestamp,
  });
  const answered = await cognito.send(
    new RespondToAuthChallengeCommand({
      ChallengeName: 'PASSWORD_VERIFIER',
      ClientId: input.clientId,
      ChallengeResponses: {
        USERNAME: userIdForSrp,
        PASSWORD_CLAIM_SECRET_BLOCK: secretBlock,
        PASSWORD_CLAIM_SIGNATURE: signature,
        TIMESTAMP: timestamp,
      },
    }),
  );
  const result = answered.AuthenticationResult;
  if (result?.AccessToken === undefined || result.IdToken === undefined) {
    throw new Error(`Sign-in did not finish (challenge ${String(answered.ChallengeName)})`);
  }
  return {
    accessToken: result.AccessToken,
    idToken: result.IdToken,
    expiresIn: result.ExpiresIn ?? 3600,
  };
}
