import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addCdlStage, type CdlStacks, type CdlStageOptions } from '../lib/cdl-app.js';
import { resolveStage, type StageConfig, type StageOptions } from '../lib/stages.js';

/** The feature flags and other context from cdk.json, so tests synthesize what the CLI does. */
const cdkJsonContext = (
  JSON.parse(readFileSync(join(import.meta.dirname, '..', 'cdk.json'), 'utf8')) as {
    context: Record<string, unknown>;
  }
).context;

export interface SynthesizedStage {
  readonly app: App;
  readonly stage: StageConfig;
  readonly stacks: CdlStacks;
  readonly templates: Readonly<Record<Exclude<keyof CdlStacks, 'publicSite'>, Template>> & {
    /** Only on stages with a public site. */
    readonly publicSite?: Template;
  };
}

/**
 * The Public API of a stage's deployed Edge stack, as `npm run deploy` passes it
 * (`deployedApiBaseUrl`): AWS's example distribution.
 */
export const DEPLOYED_API = 'https://d111111abcdef8.cloudfront.net/api/v1';

/**
 * Builds one stage exactly as `bin/cdl.ts` does under `npm run deploy` (with the Edge output
 * `DEPLOYED_API` unless `publicSiteApi` says otherwise), in a throwaway output directory.
 */
export function synthStage(
  name: string,
  options: StageOptions &
    CdlStageOptions & {
      /** Stacks whose assets are really bundled, e.g. `['Cdl-dev-x-Data']`; none by default. */
      readonly bundlingStacks?: readonly string[];
    } = {},
): SynthesizedStage {
  const app = new App({
    outdir: mkdtempSync(join(tmpdir(), 'cdl-cdk-')),
    // Skip asset bundling (esbuild + the linux-arm64 sharp install): the templates do not
    // depend on it, and `npm run synth` in verify bundles every function for real.
    context: { ...cdkJsonContext, 'aws:cdk:bundling-stacks': options.bundlingStacks ?? [] },
  });
  const stage = resolveStage(name, options);
  const stacks = addCdlStage(app, stage, {
    publicSiteApi: options.publicSiteApi ?? { deployed: DEPLOYED_API },
  });
  return {
    app,
    stage,
    stacks,
    templates: {
      foundation: Template.fromStack(stacks.foundation),
      data: Template.fromStack(stacks.data),
      ingest: Template.fromStack(stacks.ingest),
      api: Template.fromStack(stacks.api),
      edge: Template.fromStack(stacks.edge),
      ops: Template.fromStack(stacks.ops),
      ...(stacks.publicSite ? { publicSite: Template.fromStack(stacks.publicSite) } : {}),
    },
  };
}

export interface CfnResourceJson {
  readonly Type: string;
  readonly Properties?: Record<string, unknown>;
  readonly DeletionPolicy?: string;
  readonly DependsOn?: string | string[];
}

export function resourcesOf(template: Template): [string, CfnResourceJson][] {
  const json = template.toJSON() as { Resources?: Record<string, CfnResourceJson> };
  return Object.entries(json.Resources ?? {});
}

/** Removes asset hashes so snapshots only change when the infrastructure does. */
export function stripAssetHashes(template: Template): unknown {
  return JSON.parse(
    JSON.stringify(template.toJSON())
      .replace(/[0-9a-f]{64}(\.zip)?/g, '<asset-hash>')
      // Lambda version logical IDs end in a hash of the function's code and configuration.
      .replace(/(CurrentVersion[0-9A-F]{8})[0-9a-f]{32}/g, '$1<code-hash>')
      .replace(/cdk-hnb659fds-assets-\d{12}-[a-z0-9-]+/g, '<asset-bucket>'),
  ) as unknown;
}
