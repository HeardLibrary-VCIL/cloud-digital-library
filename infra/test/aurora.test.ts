import { Match } from 'aws-cdk-lib/assertions';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../lib/constructs/cdl-function.js';
import { resourcesOf, synthStage } from './helpers.js';

/** A `Ref` to a logical ID with this prefix, for CDK `Match` and for vitest `expect`. */
const ref = (prefix: string) => ({ Ref: Match.stringLikeRegexp(`^${prefix}`) });
const vref = (prefix: string) => ({ Ref: expect.stringMatching(`^${prefix}`) as unknown });

describe('Data stack: Aurora and the migrator (S1)', () => {
  const synthesized = synthStage('dev-x');
  const data = synthesized.templates.data;

  describe('Aurora cluster', () => {
    it('is Aurora PostgreSQL 17 Serverless v2 scaling 0-2 ACU with auto-pause and the Data API', () => {
      data.resourceCountIs('AWS::RDS::DBCluster', 1);
      data.hasResourceProperties('AWS::RDS::DBCluster', {
        Engine: 'aurora-postgresql',
        EngineVersion: Match.stringLikeRegexp('^17\\.'),
        DBClusterIdentifier: 'cdl-dev-x-aurora',
        DatabaseName: 'cdl',
        ServerlessV2ScalingConfiguration: {
          MinCapacity: 0,
          MaxCapacity: 2,
          SecondsUntilAutoPause: 600,
        },
        EnableHttpEndpoint: true,
        StorageEncrypted: true,
        EnableIAMDatabaseAuthentication: false,
        BackupRetentionPeriod: 1,
        DeletionProtection: false,
      });
    });

    it('has exactly one serverless writer, not publicly accessible, and no readers', () => {
      data.resourceCountIs('AWS::RDS::DBInstance', 1);
      data.hasResourceProperties('AWS::RDS::DBInstance', {
        DBInstanceClass: 'db.serverless',
        DBInstanceIdentifier: 'cdl-dev-x-aurora-writer',
        PubliclyAccessible: false,
        AutoMinorVersionUpgrade: false,
      });
    });

    it('lives in the Foundation VPC’s isolated subnets behind a security group with no rules', () => {
      data.hasResourceProperties('AWS::RDS::DBSubnetGroup', {
        DBSubnetGroupName: 'cdl-dev-x-aurora',
        SubnetIds: Match.arrayWith([
          {
            'Fn::GetStackOutput': Match.objectLike({ StackName: 'Cdl-dev-x-Foundation' }),
          },
        ]),
      });
      const foundation = synthesized.templates.foundation.toJSON() as {
        Outputs: Record<string, { Value: { Ref?: string } }>;
      };
      const exportedRefs = Object.values(foundation.Outputs).map((output) => output.Value.Ref);
      expect(exportedRefs).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^VpcisolatedSubnet1/),
          expect.stringMatching(/^VpcisolatedSubnet2/),
        ]),
      );

      const groups = data.findResources('AWS::EC2::SecurityGroup');
      expect(Object.keys(groups)).toHaveLength(1);
      const props = (Object.values(groups)[0] as { Properties: Record<string, unknown> })
        .Properties;
      expect(props['GroupName']).toBe('cdl-dev-x-aurora');
      expect(props).not.toHaveProperty('SecurityGroupIngress');
      // CDK's "no egress" placeholder: one rule to an unroutable address.
      expect(props['SecurityGroupEgress']).toEqual([
        expect.objectContaining({ CidrIp: '255.255.255.255/32' }),
      ]);
      data.resourceCountIs('AWS::EC2::SecurityGroupIngress', 0);
    });

    it('keeps its credentials in a generated Secrets Manager secret, never in the template', () => {
      data.hasResourceProperties('AWS::SecretsManager::Secret', {
        Name: 'cdl-dev-x/aurora/admin',
        GenerateSecretString: Match.objectLike({
          SecretStringTemplate: '{"username":"cdl_admin"}',
          GenerateStringKey: 'password',
        }),
      });
      data.hasResourceProperties('AWS::RDS::DBCluster', {
        MasterUserPassword: {
          'Fn::Join': ['', Match.arrayWith([':SecretString:password::}}'])],
        },
      });
    });

    it('is destroyed with a dev stage and protected and retained in demo', () => {
      data.hasResource('AWS::RDS::DBCluster', { DeletionPolicy: 'Delete' });
      expect(synthesized.stacks.data.terminationProtection).toBe(false);

      const demo = synthStage('demo');
      demo.templates.data.hasResource('AWS::RDS::DBCluster', {
        DeletionPolicy: 'Retain',
        Properties: Match.objectLike({
          DeletionProtection: true,
          BackupRetentionPeriod: 7,
          ServerlessV2ScalingConfiguration: {
            MinCapacity: 0,
            MaxCapacity: 16,
            SecondsUntilAutoPause: 3600,
          },
        }),
      });
      expect(demo.stacks.data.terminationProtection).toBe(true);
      synthStage('share').templates.data.hasResourceProperties('AWS::RDS::DBCluster', {
        ServerlessV2ScalingConfiguration: {
          MinCapacity: 0,
          MaxCapacity: 4,
          SecondsUntilAutoPause: 3600,
        },
      });
    });

    it('has no RDS Proxy, no logical replication and no cluster parameter overrides', () => {
      // Each of these would keep the writer from auto-pausing (build plan §4).
      data.resourceCountIs('AWS::RDS::DBProxy', 0);
      data.resourceCountIs('AWS::RDS::DBClusterParameterGroup', 0);
      data.hasResourceProperties('AWS::RDS::DBCluster', {
        DBClusterParameterGroupName: 'default.aurora-postgresql17',
      });
    });
  });

  describe('migrator', () => {
    const fn = () => {
      const functions = resourcesOf(data).filter(
        ([, resource]) =>
          resource.Type === 'AWS::Lambda::Function' &&
          resource.Properties?.['FunctionName'] === 'cdl-dev-x-migrator',
      );
      expect(functions).toHaveLength(1);
      return functions[0]?.[1];
    };

    it('is an arm64 Node.js 24 function with one reserved slot, tracing and its own log group', () => {
      expect(fn()?.Properties).toMatchObject({
        Architectures: ['arm64'],
        Runtime: 'nodejs24.x',
        MemorySize: 512,
        Timeout: 300,
        ReservedConcurrentExecutions: 1,
        TracingConfig: { Mode: 'Active' },
        LoggingConfig: expect.objectContaining({
          LogFormat: 'JSON',
          LogGroup: vref('MigratorLogs'),
        }) as unknown,
      });
      data.hasResourceProperties('AWS::Logs::LogGroup', {
        LogGroupName: '/cdl-dev-x/lambda/migrator',
        RetentionInDays: 14,
      });
    });

    it('gets the cluster and secret ARNs (not the secret value) in its environment', () => {
      const variables = (
        fn()?.Properties?.['Environment'] as { Variables: Record<string, unknown> }
      ).Variables;
      expect(variables).toMatchObject({
        CDL_DB_NAME: 'cdl',
        CDL_DB_SECRET_ARN: vref('ClusterSecretAttachment'),
        CDL_DB_CLUSTER_ARN: {
          'Fn::Join': ['', ['arn:aws:rds:us-east-1:123456789012:cluster:', vref('Cluster')]],
        },
        POWERTOOLS_SERVICE_NAME: 'migrator',
      });
      expect(JSON.stringify(variables)).not.toContain('SecretString');
    });

    it('may use the Data API on this cluster and read this secret, nothing broader', () => {
      data.hasResourceProperties('AWS::IAM::Policy', {
        PolicyDocument: {
          Statement: Match.arrayWith([
            {
              Effect: 'Allow',
              Action: [
                'rds-data:BatchExecuteStatement',
                'rds-data:BeginTransaction',
                'rds-data:CommitTransaction',
                'rds-data:ExecuteStatement',
                'rds-data:RollbackTransaction',
              ],
              Resource: {
                'Fn::Join': ['', ['arn:aws:rds:us-east-1:123456789012:cluster:', ref('Cluster')]],
              },
            },
            {
              Effect: 'Allow',
              Action: ['secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue'],
              Resource: ref('ClusterSecretAttachment'),
            },
          ]),
        },
        Roles: [ref('MigratorRole')],
      });
      const roleId = (fn()?.Properties?.['Role'] as { 'Fn::GetAtt': [string, string] })[
        'Fn::GetAtt'
      ][0];
      const role = resourcesOf(data).find(([id]) => id === roleId)?.[1];
      expect(role?.Properties).not.toHaveProperty('ManagedPolicyArns');
      expect(JSON.stringify(data.toJSON())).not.toContain('logs:CreateLogGroup');
    });

    it('raises an error alarm, which notifies only on stages with alarms enabled', () => {
      data.hasResourceProperties('AWS::CloudWatch::Alarm', {
        AlarmName: 'cdl-dev-x-migrator-errors',
        MetricName: 'Errors',
        Namespace: 'AWS/Lambda',
        Threshold: 1,
        ActionsEnabled: false,
        AlarmActions: [Match.objectLike({ 'Fn::GetStackOutput': Match.anyValue() })],
      });
      synthStage('test').templates.data.hasResourceProperties('AWS::CloudWatch::Alarm', {
        AlarmName: 'cdl-test-migrator-errors',
        ActionsEnabled: true,
      });
    });

    it('runs as a CDK Trigger after the cluster and its writer exist, on every handler change', () => {
      data.hasResource('Custom::Trigger', {
        Properties: {
          HandlerArn: ref('MigratorFunctionCurrentVersion'),
          InvocationType: 'RequestResponse',
          Timeout: '300000',
          ExecuteOnHandlerChange: true,
        },
        DependsOn: Match.arrayWith([
          Match.stringLikeRegexp('^Cluster[0-9A-F]{8}$'),
          Match.stringLikeRegexp('^ClusterWriter'),
        ]),
      });
    });

    it('keeps the Trigger provider’s logs in a stage-owned log group it cannot recreate', () => {
      data.hasResourceProperties('AWS::Logs::LogGroup', {
        LogGroupName: '/cdl-dev-x/custom-resource/trigger',
        RetentionInDays: 14,
      });
      const providerRoles = resourcesOf(data).filter(([id]) =>
        id.startsWith('AWSCDKTriggerCustomResourceProviderCustomResourceProviderRole'),
      );
      expect(providerRoles).toHaveLength(1);
      const props = providerRoles[0]?.[1].Properties ?? {};
      expect(props).not.toHaveProperty('ManagedPolicyArns');
      expect(
        (props['Policies'] as { PolicyName: string }[]).map((policy) => policy.PolicyName),
      ).toEqual(['Inline', 'WriteOwnLogGroup']);
    });

    it('bundles the handler, its source map and every SQL migration', () => {
      // Template tests skip bundling (helpers.ts); bundle the Data stack for real here.
      const bundled = synthStage('dev-x', { bundlingStacks: ['Cdl-dev-x-Data'] });
      const migrator = resourcesOf(bundled.templates.data).find(
        ([, resource]) => resource.Properties?.['FunctionName'] === 'cdl-dev-x-migrator',
      )?.[1];
      const key = (migrator?.Properties?.['Code'] as { S3Key: string }).S3Key;
      const assetDir = join(bundled.app.synth().directory, `asset.${key.replace(/\.zip$/, '')}`);
      expect(existsSync(join(assetDir, 'index.mjs'))).toBe(true);
      expect(existsSync(join(assetDir, 'index.mjs.map'))).toBe(true);
      const migrations = join(REPO_ROOT, 'packages', 'db', 'migrations');
      expect(readdirSync(join(assetDir, 'migrations')).sort()).toEqual(
        readdirSync(migrations).sort(),
      );
      expect(readFileSync(join(assetDir, 'migrations', 'meta', '_journal.json'), 'utf8')).toBe(
        readFileSync(join(migrations, 'meta', '_journal.json'), 'utf8'),
      );
    });
  });

  it('exports what integration tests and later stacks need', () => {
    for (const output of [
      'ClusterArn',
      'ClusterIdentifier',
      'SecretArn',
      'DatabaseName',
      'MigratorFunctionName',
    ]) {
      data.hasOutput(output, {});
    }
  });
});
