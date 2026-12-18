import { Aspects, Tags, Validations, type App } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { ApiStack } from './stacks/api-stack.js';
import { DataStack } from './stacks/data-stack.js';
import { EdgeStack } from './stacks/edge-stack.js';
import { FoundationStack } from './stacks/foundation-stack.js';
import { IngestStack } from './stacks/ingest-stack.js';
import { OpsStack } from './stacks/ops-stack.js';
import {
  PublicSiteStack,
  readPublicSiteConfig,
  type PublicSiteApi,
} from './stacks/public-site-stack.js';
import { readUiTheme } from './constructs/admin-ui-site.js';
import { TagRawResources } from './constructs/raw-resources.js';
import { stackName, stageTags, type StageConfig } from './stages.js';

export interface CdlStacks {
  readonly foundation: FoundationStack;
  readonly data: DataStack;
  readonly ingest: IngestStack;
  readonly api: ApiStack;
  readonly edge: EdgeStack;
  readonly ops: OpsStack;
  /** Only on stages with a public site (`infra/public-site.json`, ADR 0031). */
  readonly publicSite?: PublicSiteStack;
}

export interface CdlStageOptions {
  /** Where the stage's public site finds its Public API (context values; `readPublicSiteConfig`). */
  readonly publicSiteApi?: PublicSiteApi;
}

/**
 * Adds one stage's stacks to the app, tags everything and registers cdk-nag. Shared by
 * `bin/cdl.ts` and the tests so the assertions run against exactly what gets deployed.
 */
export function addCdlStage(
  app: App,
  stage: StageConfig,
  options: CdlStageOptions = {},
): CdlStacks {
  const tags = stageTags(stage);
  const common = {
    env: { account: stage.env.account, region: stage.env.region },
    // Stack-level tags: the stacks themselves are tagged, and CloudFormation propagates them
    // to every resource it can tag at deploy time.
    tags,
    stage,
  };

  const foundation = new FoundationStack(app, stackName(stage, 'Foundation'), {
    ...common,
    stackName: stackName(stage, 'Foundation'),
    description: `Cloud Digital Library ${stage.name}: VPC, event bus, alarm topic`,
  });
  const data = new DataStack(app, stackName(stage, 'Data'), {
    ...common,
    stackName: stackName(stage, 'Data'),
    description: `Cloud Digital Library ${stage.name}: S3 buckets, Aurora PostgreSQL, migrations (stateful)`,
    vpc: foundation.vpc,
    alarmTopic: foundation.alarmTopic,
  });
  const ingest = new IngestStack(app, stackName(stage, 'Ingest'), {
    ...common,
    stackName: stackName(stage, 'Ingest'),
    description: `Cloud Digital Library ${stage.name}: batch ingest validation and processing workflow`,
    data,
    alarmTopic: foundation.alarmTopic,
  });
  const api = new ApiStack(app, stackName(stage, 'Api'), {
    ...common,
    stackName: stackName(stage, 'Api'),
    description: `Cloud Digital Library ${stage.name}: Admin and Public HTTP APIs and their Lambdas`,
    data,
    ingest,
    eventBus: foundation.eventBus,
    alarmTopic: foundation.alarmTopic,
  });
  const edge = new EdgeStack(app, stackName(stage, 'Edge'), {
    ...common,
    stackName: stackName(stage, 'Edge'),
    description: `Cloud Digital Library ${stage.name}: CloudFront, IIIF image, Public API, staff UI`,
    derivativesBucket: data.derivativesBucket,
    mediaBucket: data.mediaBucket,
    accessLogsBucket: data.accessLogsBucket,
    alarmTopic: foundation.alarmTopic,
    eventBus: foundation.eventBus,
    publicApi: api.publicApi.api,
    adminApi: api.adminApi.api,
    users: data.users,
  });
  const ops = new OpsStack(app, stackName(stage, 'Ops'), {
    ...common,
    stackName: stackName(stage, 'Ops'),
    description: `Cloud Digital Library ${stage.name}: budget and (later) dashboards and alarms`,
    alarmTopic: foundation.alarmTopic,
  });
  // Wired by the Public API's URL only: no construct or export of the stacks above (ADR 0031).
  const publicSiteConfig = readPublicSiteConfig(stage, options.publicSiteApi);
  const publicSite =
    publicSiteConfig === undefined
      ? undefined
      : new PublicSiteStack(app, stackName(stage, 'PublicSite'), {
          ...common,
          stackName: stackName(stage, 'PublicSite'),
          description: `Cloud Digital Library ${stage.name}: public site (bucket, CloudFront, CSP)`,
          config: publicSiteConfig,
          theme: readUiTheme(),
        });

  for (const [key, value] of Object.entries(tags)) {
    Tags.of(app).add(key, value);
  }
  Aspects.of(app).add(new TagRawResources(tags));
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app));

  return { foundation, data, ingest, api, edge, ops, ...(publicSite ? { publicSite } : {}) };
}
