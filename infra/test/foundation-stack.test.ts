import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { resourcesOf, synthStage } from './helpers.js';

describe('Foundation stack', () => {
  const { templates } = synthStage('dev-x');
  const foundation = templates.foundation;

  describe('VPC', () => {
    it('is a single isolated VPC with two subnets in two different AZs', () => {
      foundation.resourceCountIs('AWS::EC2::VPC', 1);
      foundation.hasResourceProperties('AWS::EC2::VPC', {
        CidrBlock: '10.40.0.0/16',
        EnableDnsHostnames: true,
        EnableDnsSupport: true,
        Tags: Match.arrayWith([{ Key: 'Name', Value: 'cdl-dev-x-vpc' }]),
      });

      const subnets = foundation.findResources('AWS::EC2::Subnet');
      const azs = Object.values(subnets).map(
        (subnet) =>
          (subnet as { Properties: { AvailabilityZone: unknown } }).Properties.AvailabilityZone,
      );
      expect(azs).toEqual([
        { 'Fn::Select': [0, { 'Fn::GetAZs': '' }] },
        { 'Fn::Select': [1, { 'Fn::GetAZs': '' }] },
      ]);
      for (const subnet of Object.values(subnets)) {
        expect(subnet).toMatchObject({ Properties: { MapPublicIpOnLaunch: false } });
      }
    });

    it('has no NAT gateway, internet gateway, elastic IP, endpoint or default route', () => {
      for (const type of [
        'AWS::EC2::NatGateway',
        'AWS::EC2::InternetGateway',
        'AWS::EC2::EgressOnlyInternetGateway',
        'AWS::EC2::VPCGatewayAttachment',
        'AWS::EC2::EIP',
        'AWS::EC2::VPCEndpoint',
        'AWS::EC2::TransitGatewayAttachment',
      ]) {
        foundation.resourceCountIs(type, 0);
      }
      // Isolated route tables only carry the implicit local route.
      foundation.resourceCountIs('AWS::EC2::Route', 0);
    });

    it('restricts the default security group, logging to a stage-owned log group', () => {
      foundation.resourceCountIs('Custom::VpcRestrictDefaultSG', 1);
      foundation.hasResourceProperties('AWS::Logs::LogGroup', {
        LogGroupName: '/cdl-dev-x/custom-resource/vpc-restrict-default-sg',
        RetentionInDays: 14,
      });
      const handlers = resourcesOf(foundation).filter(
        ([, r]) => r.Type === 'AWS::Lambda::Function',
      );
      expect(handlers).toHaveLength(1);
      expect(handlers[0]?.[1].Properties?.['LoggingConfig']).toEqual({
        LogGroup: { Ref: expect.stringMatching(/^RestrictDefaultSgLogs/) as unknown },
      });
    });

    it('lets the custom resource write only to its own log group, never create one', () => {
      const roles = resourcesOf(foundation).filter(([id]) =>
        id.startsWith('CustomVpcRestrictDefaultSGCustomResourceProviderRole'),
      );
      expect(roles).toHaveLength(1);
      const props = roles[0]?.[1].Properties ?? {};
      expect(props).not.toHaveProperty('ManagedPolicyArns');
      const policies = props['Policies'] as { PolicyName: string; PolicyDocument: unknown }[];
      expect(policies.map((policy) => policy.PolicyName)).toEqual(['Inline', 'WriteOwnLogGroup']);
      expect(policies[1]?.PolicyDocument).toEqual({
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
            Resource: {
              'Fn::GetAtt': [expect.stringMatching(/^RestrictDefaultSgLogs/) as unknown, 'Arn'],
            },
          },
        ],
      });
      expect(JSON.stringify(foundation.toJSON())).not.toContain('logs:CreateLogGroup');
    });

    it('sends all VPC flow logs to a log group with retention', () => {
      foundation.hasResourceProperties('AWS::EC2::FlowLog', {
        ResourceType: 'VPC',
        TrafficType: 'ALL',
        LogDestinationType: 'cloud-watch-logs',
      });
      foundation.hasResource('AWS::Logs::LogGroup', {
        Properties: { LogGroupName: '/cdl-dev-x/vpc-flow-logs', RetentionInDays: 14 },
        DeletionPolicy: 'Delete',
      });
    });
  });

  it('creates the cdl-<stage> event bus', () => {
    foundation.resourceCountIs('AWS::Events::EventBus', 1);
    foundation.hasResourceProperties('AWS::Events::EventBus', { Name: 'cdl-dev-x' });
  });

  describe('alarm topic', () => {
    it('is named for the stage and has no subscription by default', () => {
      foundation.hasResourceProperties('AWS::SNS::Topic', { TopicName: 'cdl-dev-x-alarms' });
      foundation.resourceCountIs('AWS::SNS::Subscription', 0);
    });

    it('enforces TLS and lets only this account’s budgets publish', () => {
      foundation.hasResourceProperties('AWS::SNS::TopicPolicy', {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Effect: 'Deny',
              Action: 'sns:Publish',
              Condition: { Bool: { 'aws:SecureTransport': 'false' } },
            }),
            Match.objectLike({
              Sid: 'AllowBudgetsPublish',
              Effect: 'Allow',
              Principal: { Service: 'budgets.amazonaws.com' },
              Action: 'sns:Publish',
              Condition: {
                StringEquals: { 'aws:SourceAccount': '123456789012' },
                ArnLike: { 'aws:SourceArn': 'arn:aws:budgets::123456789012:*' },
              },
            }),
          ]),
        },
      });
    });

    it('subscribes the alarm email when one is configured', () => {
      const withEmail = synthStage('dev-x', { alarmEmail: 'ops@example.edu' }).templates.foundation;
      withEmail.hasResourceProperties('AWS::SNS::Subscription', {
        Protocol: 'email',
        Endpoint: 'ops@example.edu',
      });
    });
  });

  it('exports the outputs later slices and the deploy report need', () => {
    for (const output of [
      'VpcId',
      'IsolatedSubnetIds',
      'EventBusName',
      'EventBusArn',
      'AlarmTopicArn',
    ]) {
      foundation.hasOutput(output, {});
    }
  });

  it('retains demo logs and keeps 30 days', () => {
    const demo = synthStage('demo').templates.foundation;
    demo.hasResource('AWS::Logs::LogGroup', {
      Properties: { LogGroupName: '/cdl-demo/vpc-flow-logs', RetentionInDays: 30 },
      DeletionPolicy: 'Retain',
    });
  });
});
