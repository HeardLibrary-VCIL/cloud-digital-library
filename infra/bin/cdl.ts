#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { addCdlStage } from '../lib/cdl-app.js';
import { findDeploymentTarget, PLACEHOLDER_ACCOUNT } from '../lib/deployment-target.js';
import { resolveStage } from '../lib/stages.js';

const app = new App();

function contextString(key: string): string | undefined {
  const value: unknown = app.node.tryGetContext(key);
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new Error(`Context "${key}" must be a string.`);
  return value;
}

const stage = resolveStage(contextString('stage'), {
  owner: contextString('owner'),
  alarmEmail: contextString('alarmEmail'),
});
if (findDeploymentTarget(stage.name) === undefined) {
  console.warn(
    `cdl: no deployment target (cdl.local.json or CDL_AWS_ACCOUNT); synthesizing stage ` +
      `${stage.name} for the placeholder account ${PLACEHOLDER_ACCOUNT}. Deploys need a target.`,
  );
}
addCdlStage(app, stage, {
  publicSiteApi: {
    override: contextString('publicSiteApiBaseUrl'),
    deployed: contextString('deployedApiBaseUrl'),
    required: contextString('requirePublicSite') === 'true',
  },
});
