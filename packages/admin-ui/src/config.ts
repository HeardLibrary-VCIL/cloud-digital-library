/**
 * Runtime configuration, served by the stage as `/config.json` (written by the Edge stack's UI
 * deployment, so one build serves every stage). The Admin API and the IIIF image service share
 * the UI's origin behind CloudFront.
 */
export interface UiConfig {
  readonly stage: string;
  readonly region: string;
  readonly userPoolId: string;
  readonly clientId: string;
  /** Cognito managed login, e.g. `https://cdl-dev-mz-123456789012.auth.us-east-1.amazoncognito.com`. */
  readonly cognitoDomain: string;
}

/** Same-origin base path of the Admin API (ADR 0019). */
export const ADMIN_API_BASE = '/api/admin/v1';
/** Same-origin base path of the IIIF Image API 3.0 (ADR 0014). */
export const IIIF_IMAGE_BASE = '/iiif/3';

function isConfig(value: unknown): value is UiConfig {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return ['stage', 'region', 'userPoolId', 'clientId', 'cognitoDomain'].every(
    (key) => typeof record[key] === 'string' && record[key] !== '',
  );
}

export async function loadConfig(fetchImpl: typeof fetch = fetch): Promise<UiConfig> {
  const response = await fetchImpl('/config.json', { cache: 'no-store' });
  if (!response.ok) throw new Error(`config.json: HTTP ${String(response.status)}`);
  const value: unknown = await response.json();
  if (!isConfig(value)) throw new Error('config.json is incomplete');
  return value;
}
