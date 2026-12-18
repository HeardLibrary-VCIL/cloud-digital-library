import { CfnOutput, Fn, Stack, type StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import type { Construct } from 'constructs';
import { ownProviderLogGroup } from '../constructs/raw-resources.js';
import { resourceName, type StageConfig } from '../stages.js';

export interface FoundationStackProps extends StackProps {
  readonly stage: StageConfig;
}

/**
 * Stateless per-stage foundation (build plan §6.2): an isolated two-AZ VPC with no NAT
 * gateway, the stage's EventBridge bus and the SNS topic that alarms and budgets notify.
 */
export class FoundationStack extends Stack {
  readonly vpc: ec2.Vpc;
  readonly eventBus: events.EventBus;
  readonly alarmTopic: sns.Topic;

  constructor(scope: Construct, id: string, props: FoundationStackProps) {
    super(scope, id, props);
    const { stage } = props;

    // No Lambda runs inside the VPC (they reach Aurora through the Data API), so the VPC
    // needs no internet gateway, NAT gateway or interface endpoints: networking costs $0.
    this.vpc = new ec2.Vpc(this, 'Vpc', {
      vpcName: resourceName(stage, 'vpc'),
      ipAddresses: ec2.IpAddresses.cidr(stage.vpcCidr),
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
      // Strip all rules from the default security group (CIS AWS 5.4); CDK does this with a
      // custom resource, whose logs we keep in a stage-owned log group.
      restrictDefaultSecurityGroup: true,
    });
    ownProviderLogGroup(this, stage, {
      providerId: 'Custom::VpcRestrictDefaultSGCustomResourceProvider',
      id: 'RestrictDefaultSgLogs',
      name: 'vpc-restrict-default-sg',
    });

    const flowLogGroup = new logs.LogGroup(this, 'VpcFlowLogs', {
      logGroupName: `/${stage.prefix}/vpc-flow-logs`,
      retention: stage.logRetention,
      removalPolicy: stage.removalPolicy,
    });
    this.vpc.addFlowLog('FlowLog', {
      destination: ec2.FlowLogDestination.toCloudWatchLogs(flowLogGroup),
      trafficType: ec2.FlowLogTrafficType.ALL,
    });

    this.eventBus = new events.EventBus(this, 'EventBus', {
      // The plan names the bus after the stage itself: cdl-<stage>.
      eventBusName: stage.prefix,
      description: `Cloud Digital Library domain events (${stage.name})`,
    });

    this.alarmTopic = new sns.Topic(this, 'AlarmTopic', {
      topicName: resourceName(stage, 'alarms'),
      displayName: `CDL ${stage.name} alarms`,
      // TLS-only. No SSE: AWS Budgets and CloudWatch alarms cannot publish to a topic that
      // uses the AWS-managed SNS key, a customer-managed key costs $1/month per stage, and the
      // topic only ever carries alarm and budget notifications, never library data.
      enforceSSL: true,
    });
    // AWS Budgets publishes budget alerts to the topic; scope it to this account's budgets.
    this.alarmTopic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowBudgetsPublish',
        principals: [new iam.ServicePrincipal('budgets.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [this.alarmTopic.topicArn],
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': `arn:${this.partition}:budgets::${this.account}:*` },
        },
      }),
    );
    if (stage.alarmEmail !== undefined) {
      this.alarmTopic.addSubscription(new subscriptions.EmailSubscription(stage.alarmEmail));
    }
    new CfnOutput(this, 'VpcId', { value: this.vpc.vpcId });
    new CfnOutput(this, 'IsolatedSubnetIds', {
      value: this.vpc.isolatedSubnets.map((subnet) => subnet.subnetId).join(','),
    });
    new CfnOutput(this, 'EventBusName', { value: this.eventBus.eventBusName });
    new CfnOutput(this, 'EventBusArn', { value: this.eventBus.eventBusArn });
    new CfnOutput(this, 'AlarmTopicArn', { value: this.alarmTopic.topicArn });
  }

  /**
   * The first two AZs of the region, resolved by CloudFormation (`Fn::GetAZs`) instead of a
   * synth-time context lookup, so `cdk synth` and the tests never need AWS credentials and
   * no AZ name is hard-coded.
   */
  override get availabilityZones(): string[] {
    return [Fn.select(0, Fn.getAzs()), Fn.select(1, Fn.getAzs())];
  }
}
