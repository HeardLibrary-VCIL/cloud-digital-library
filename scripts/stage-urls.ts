/**
 * Prints a deployed stage's URLs from its stack outputs (ADR 0038), so docs and config need not
 * write them down: the staff UI, the public site, the Public, IIIF and Admin APIs and the sign-in
 * domain. Read-only (CloudFormation DescribeStacks), after scripts/aws-guard.sh for the stage.
 *
 *   npm run urls -- --stage demo            a table
 *   npm run -s urls -- --stage demo --json  one JSON object, e.g. for `jq -r .staffUi`
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isValidStageName, stackName } from '../infra/lib/stages.js';
import { stackOutputs } from './lib/stack-outputs.js';

export interface StageUrl {
  readonly key: string;
  readonly label: string;
  /** Undefined when the stack or output is not deployed. */
  readonly url: string | undefined;
  /** Where the URL comes from, e.g. `Cdl-demo-Edge output AdminUiUrl`. */
  readonly source: string;
}

type Outputs = Record<string, string> | undefined;

/** The stage's URLs from the outputs of its Edge and PublicSite stacks. */
export function stageUrls(stage: string, edge: Outputs, publicSite: Outputs): StageUrl[] {
  const from = (stack: string, outputs: Outputs, output: string) => ({
    url: outputs?.[output] === '' ? undefined : outputs?.[output],
    source: `${stackName({ name: stage }, stack)} output ${output}`,
  });
  const urls: StageUrl[] = [
    { key: 'staffUi', label: 'Staff UI', ...from('Edge', edge, 'AdminUiUrl') },
    { key: 'publicSite', label: 'Public site', ...from('PublicSite', publicSite, 'PublicSiteUrl') },
    { key: 'publicApi', label: 'Public API', ...from('Edge', edge, 'PublicApiBaseUrl') },
    {
      key: 'iiifPresentation',
      label: 'IIIF Presentation 3',
      ...from('Edge', edge, 'IiifPresentationBaseUrl'),
    },
    { key: 'iiifImage', label: 'IIIF Image API 3', ...from('Edge', edge, 'IiifImageBaseUrl') },
    { key: 'adminApi', label: 'Admin API', ...from('Edge', edge, 'AdminApiBaseUrl') },
    { key: 'signIn', label: 'Sign-in (Cognito)', ...from('Edge', edge, 'CognitoDomainUrl') },
  ];
  // A public site pointed at another API (cdl.local.json or -c publicSiteApiBaseUrl) says so.
  const siteApi = from('PublicSite', publicSite, 'PublicSiteApiBaseUrl');
  if (siteApi.url !== undefined && siteApi.url !== edge?.['PublicApiBaseUrl']) {
    urls.splice(2, 0, { key: 'publicSiteApi', label: "Public site's API", ...siteApi });
  }
  return urls;
}

/** The table `npm run urls` prints. */
export function formatUrls(urls: readonly StageUrl[]): string {
  const width = Math.max(...urls.map((u) => u.label.length));
  return urls
    .map((u) => `${u.label.padEnd(width)}  ${u.url ?? `(not deployed yet: ${u.source})`}`)
    .join('\n');
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { stage: { type: 'string' }, json: { type: 'boolean', default: false } },
  });
  const stage = values.stage;
  if (stage === undefined || !isValidStageName(stage)) {
    throw new Error('usage: npm run urls -- --stage <dev-name|test|demo|share> [--json]');
  }
  // The guard's verdict goes to stderr, so stdout holds only the URLs.
  execFileSync(join(import.meta.dirname, 'aws-guard.sh'), ['--stage', stage], {
    stdio: ['ignore', 2, 'inherit'],
  });
  const [edge, publicSite] = await Promise.all([
    stackOutputs(stage, 'Edge'),
    stackOutputs(stage, 'PublicSite'),
  ]);
  if (edge === undefined) {
    throw new Error(
      `${stackName({ name: stage }, 'Edge')} is not deployed: npm run deploy -- --stage ${stage}`,
    );
  }
  const urls = stageUrls(stage, edge, publicSite);
  process.stdout.write(
    values.json
      ? `${JSON.stringify(Object.fromEntries(urls.map((u) => [u.key, u.url ?? null])), null, 2)}\n`
      : `${formatUrls(urls)}\n`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
