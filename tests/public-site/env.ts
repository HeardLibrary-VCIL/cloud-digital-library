import { localPublicSite } from '../../infra/lib/deployment-target.js';
import { stackOutputs } from '../../scripts/lib/stack-outputs.js';

/** Where the public site tests run: the local server's port. */
export const LOCAL_PORT = 5175;

/** The seeded stage the tests expect: PUBLIC_SITE_STAGE, `demo` (default) or `share`. */
export const SITE_STAGE = siteStage(process.env['PUBLIC_SITE_STAGE'] ?? 'demo');

function siteStage(stage: string): 'demo' | 'share' {
  if (stage !== 'demo' && stage !== 'share') {
    throw new Error(`PUBLIC_SITE_STAGE=${stage}: use demo or share`);
  }
  return stage;
}

/**
 * The Public API a locally served site calls: PUBLIC_SITE_API, else the stage's
 * `publicSite.apiBaseUrl` in the gitignored cdl.local.json, else the deployed Cdl-<stage>-Edge
 * stack's output PublicApiBaseUrl (ADR 0038).
 */
export async function publicApi(): Promise<string> {
  const fromEnv = process.env['PUBLIC_SITE_API'];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv.replace(/\/+$/, '');
  const fromConfig = localPublicSite(SITE_STAGE).values['apiBaseUrl'];
  if (typeof fromConfig === 'string') return fromConfig.replace(/\/+$/, '');
  const fromEdge = (await stackOutputs(SITE_STAGE, 'Edge'))?.['PublicApiBaseUrl'];
  if (fromEdge !== undefined && fromEdge !== '') return fromEdge.replace(/\/+$/, '');
  throw new Error(
    `Cdl-${SITE_STAGE}-Edge is not deployed: set PUBLIC_SITE_API=https://<STAFF_UI_DOMAIN>/api/v1 ` +
      '(npm run urls -- --stage <stage>) for another API.',
  );
}
