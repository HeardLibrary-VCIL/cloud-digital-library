import type { Stack } from 'aws-cdk-lib';
import type { Template } from 'aws-cdk-lib/assertions';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resourcesOf, stripAssetHashes, synthStage, type CfnResourceJson } from './helpers.js';

/**
 * Resource types CloudFormation cannot tag. Anything else must carry the stage tags; a new
 * untaggable type has to be added here deliberately.
 */
const UNTAGGABLE_TYPES = new Set([
  'AWS::ApiGatewayV2::Authorizer',
  'AWS::ApiGatewayV2::Integration',
  'AWS::ApiGatewayV2::Route',
  'AWS::CDK::Metadata',
  'AWS::CloudFront::CachePolicy',
  'AWS::CloudFront::OriginAccessControl',
  'AWS::CloudFront::ResponseHeadersPolicy',
  'AWS::Cognito::ManagedLoginBranding',
  'AWS::Cognito::UserPoolClient',
  'AWS::Cognito::UserPoolDomain',
  'AWS::Cognito::UserPoolGroup',
  'AWS::EC2::SubnetRouteTableAssociation',
  'AWS::IAM::Policy',
  'AWS::Lambda::EventInvokeConfig',
  'AWS::Lambda::LayerVersion',
  'AWS::Lambda::Permission',
  'AWS::Lambda::Url',
  'AWS::Lambda::Version',
  'AWS::S3::BucketPolicy',
  'AWS::SecretsManager::SecretTargetAttachment',
  'AWS::SNS::TopicPolicy',
  'AWS::SNS::Subscription',
  'AWS::SQS::QueuePolicy',
  'Custom::CDKBucketDeployment',
  'Custom::S3AutoDeleteObjects',
  'Custom::Trigger',
  'Custom::UserPoolClientOAuth',
  'Custom::VpcRestrictDefaultSG',
]);

/** Where each resource type keeps its physical name. */
const NAME_PROPERTIES: Record<string, (props: Record<string, unknown>) => unknown> = {
  'AWS::EC2::VPC': (p) =>
    (p['Tags'] as { Key: string; Value: string }[]).find((t) => t.Key === 'Name')?.Value,
  'AWS::Events::EventBus': (p) => p['Name'],
  'AWS::SNS::Topic': (p) => p['TopicName'],
  'AWS::Logs::LogGroup': (p) => p['LogGroupName'],
  'AWS::Budgets::Budget': (p) => (p['Budget'] as { BudgetName?: unknown }).BudgetName,
  'AWS::S3::Bucket': (p) => p['BucketName'],
  'AWS::CloudWatch::Alarm': (p) => p['AlarmName'],
  'AWS::EC2::SecurityGroup': (p) => p['GroupName'],
  'AWS::RDS::DBCluster': (p) => p['DBClusterIdentifier'],
  'AWS::RDS::DBInstance': (p) => p['DBInstanceIdentifier'],
  'AWS::RDS::DBSubnetGroup': (p) => p['DBSubnetGroupName'],
  'AWS::SecretsManager::Secret': (p) => p['Name'],
  'AWS::CloudFront::Function': (p) => p['Name'],
  'AWS::CloudFront::CachePolicy': (p) => (p['CachePolicyConfig'] as { Name?: unknown }).Name,
  'AWS::CloudFront::OriginAccessControl': (p) =>
    (p['OriginAccessControlConfig'] as { Name?: unknown }).Name,
  'AWS::CloudFront::ResponseHeadersPolicy': (p) =>
    (p['ResponseHeadersPolicyConfig'] as { Name?: unknown }).Name,
  'AWS::Cognito::UserPool': (p) => p['UserPoolName'],
  'AWS::Cognito::UserPoolClient': (p) => p['ClientName'],
  'AWS::ApiGatewayV2::Api': (p) => p['Name'],
  'AWS::ApiGatewayV2::Authorizer': (p) => p['Name'],
  'AWS::SQS::Queue': (p) => p['QueueName'],
  'AWS::StepFunctions::StateMachine': (p) => p['StateMachineName'],
};

/**
 * Types whose name is optional: CDK-internal providers leave them unnamed, but every name we
 * set must carry the prefix.
 */
const OPTIONAL_NAME_PROPERTIES: Record<string, (props: Record<string, unknown>) => unknown> = {
  'AWS::Lambda::Function': (p) => p['FunctionName'],
  'AWS::IAM::Role': (p) => p['RoleName'],
};

function tagsOf(resource: CfnResourceJson): Record<string, string> | undefined {
  const props = resource.Properties ?? {};
  const tags = (props['Tags'] ?? props['ResourceTags'] ?? props['UserPoolTags']) as
    { Key: string; Value: string }[] | Record<string, string> | undefined;
  // Most types take a list of {Key, Value}; API Gateway v2 and Cognito take a map.
  if (tags === undefined || !Array.isArray(tags)) return tags;
  return Object.fromEntries(tags.map((t) => [t.Key, t.Value]));
}

describe.each(['dev-x', 'test', 'demo'])('stage %s', (stageName) => {
  const synthesized = synthStage(stageName);
  const { stage, stacks, templates } = synthesized;
  const all: [string, Template][] = Object.entries(templates);
  const allStacks: Stack[] = [
    stacks.foundation,
    stacks.data,
    stacks.api,
    stacks.edge,
    stacks.ops,
    ...(stacks.publicSite ? [stacks.publicSite] : []),
  ];

  it('passes cdk-nag AwsSolutions with no unacknowledged findings', () => {
    expect(() => synthesized.app.synth()).not.toThrow();
    const assembly = synthesized.app.synth();
    const report = JSON.parse(
      readFileSync(join(assembly.directory, 'validation-report.json'), 'utf8'),
    ) as { pluginReports: { conclusion?: string; violations?: unknown[] }[] };
    for (const plugin of report.pluginReports) {
      expect(plugin.violations ?? []).toEqual([]);
    }
  });

  it('names stacks Cdl-<stage>-<Name> and pins them to the deployment account', () => {
    expect(stacks.foundation.stackName).toBe(`Cdl-${stageName}-Foundation`);
    expect(stacks.data.stackName).toBe(`Cdl-${stageName}-Data`);
    expect(stacks.api.stackName).toBe(`Cdl-${stageName}-Api`);
    expect(stacks.edge.stackName).toBe(`Cdl-${stageName}-Edge`);
    expect(stacks.ops.stackName).toBe(`Cdl-${stageName}-Ops`);
    // Only demo has a public site (infra/public-site.json).
    expect(stacks.publicSite?.stackName).toBe(
      stageName === 'demo' ? `Cdl-${stageName}-PublicSite` : undefined,
    );
    for (const stack of allStacks) {
      expect(stack.account).toBe('123456789012');
      expect(stack.region).toBe('us-east-1');
    }
  });

  it('tags every taggable resource with Project, Stage and Owner', () => {
    const expected = { Project: 'cdl', Stage: stageName, Owner: stage.owner };
    for (const [stackKey, template] of all) {
      for (const [logicalId, resource] of resourcesOf(template)) {
        if (UNTAGGABLE_TYPES.has(resource.Type)) continue;
        expect(tagsOf(resource), `${stackKey}/${logicalId} (${resource.Type})`).toMatchObject(
          expected,
        );
      }
    }
  });

  it('tags the CloudFormation stacks themselves', () => {
    for (const stack of allStacks) {
      expect(stack.tags.tagValues()).toEqual({
        Project: 'cdl',
        Stage: stageName,
        Owner: stage.owner,
      });
    }
  });

  it('prefixes every physical name with cdl-<stage>', () => {
    let named = 0;
    for (const [stackKey, template] of all) {
      for (const [logicalId, resource] of resourcesOf(template)) {
        const optionalNameOf = OPTIONAL_NAME_PROPERTIES[resource.Type];
        const nameOf = NAME_PROPERTIES[resource.Type] ?? optionalNameOf;
        if (!nameOf) continue;
        const name = nameOf(resource.Properties ?? {});
        if (optionalNameOf && name === undefined) continue;
        expect(name, `${stackKey}/${logicalId}`).toEqual(expect.any(String));
        expect(String(name).replace(/^\//, ''), `${stackKey}/${logicalId}`).toMatch(
          new RegExp(`^${stage.prefix}(-|/|$)`),
        );
        named += 1;
      }
    }
    expect(named).toBeGreaterThanOrEqual(26);
  });

  it('has no NAT gateway anywhere', () => {
    for (const [, template] of all) template.resourceCountIs('AWS::EC2::NatGateway', 0);
  });

  it('sets retention on every log group and an owned log group on every function', () => {
    for (const [, template] of all) {
      for (const [logicalId, resource] of resourcesOf(template)) {
        if (resource.Type === 'AWS::Logs::LogGroup') {
          expect(resource.Properties?.['RetentionInDays'], logicalId).toBe(
            stageName === 'demo' ? 30 : 14,
          );
        }
        if (resource.Type === 'AWS::Lambda::Function') {
          expect(resource.Properties?.['LoggingConfig'], logicalId).toHaveProperty('LogGroup');
        }
      }
    }
  });

  it('matches the snapshot', () => {
    expect(stripAssetHashes(templates.foundation)).toMatchSnapshot('foundation');
    expect(stripAssetHashes(templates.data)).toMatchSnapshot('data');
    expect(stripAssetHashes(templates.api)).toMatchSnapshot('api');
    expect(stripAssetHashes(templates.edge)).toMatchSnapshot('edge');
    expect(stripAssetHashes(templates.ops)).toMatchSnapshot('ops');
  });
});
